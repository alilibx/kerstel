//! Pseudo-terminal sessions. Each window tab runs the user's real login shell in
//! a PTY, so everything a normal terminal runs (vim, htop, ssh, prompts) works.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

const ZSHENV: &str = include_str!("../shell/zshenv");
const KERSTEL_ZSH: &str = include_str!("../shell/kerstel.zsh");
const KERSTEL_BASH: &str = include_str!("../shell/kerstel.bash");

struct Session {
    /// The label of the window the session belongs to.
    owner: String,
    master: Box<dyn MasterPty + Send>,
    /// Bytes for the shell. A writer thread owns the PTY's writer, so a program
    /// that stops reading blocks only that thread, never the app or other sessions.
    input: Input,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// The shell's process id and name, to tell it apart from a program it runs.
    pid: Option<u32>,
    shell: String,
}

#[derive(Default)]
pub struct Sessions {
    map: Arc<Mutex<HashMap<u32, Session>>>,
    next: AtomicU32,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PtyEvent {
    Data { data: String },
    Exit { code: Option<u32> },
}

/// The queue in front of a session's writer thread, with a count of the bytes in it.
#[derive(Clone)]
struct Input {
    tx: Sender<Vec<u8>>,
    queued: Arc<AtomicUsize>,
}

/// How much input may wait for a program that isn't reading it. Past this, more
/// is refused rather than held in memory.
const MAX_QUEUED_INPUT: usize = 4 * 1024 * 1024;

/// The error `write` returns when the queue is full; the UI says so.
pub(crate) const INPUT_FULL: &str = "input_full";

/// What the reader and waiter threads tell the forwarder.
enum Out {
    Data(Vec<u8>),
    Eof,
    Exited,
}

/// How long output may still arrive after the shell exits. A job the shell left
/// running in the background can hold the PTY open for much longer than that.
const DRAIN_AFTER_EXIT: Duration = Duration::from_millis(300);

impl Sessions {
    /// Starts `cmd` in a new PTY and returns its id. `emit` receives its output,
    /// then exactly one `Exit`; it returns false once nobody is listening, and the
    /// shell is then killed.
    pub(crate) fn spawn(
        &self,
        owner: &str,
        cmd: CommandBuilder,
        size: PtySize,
        mut emit: impl FnMut(PtyEvent) -> bool + Send + 'static,
    ) -> Result<u32, String> {
        // Held until the session is in the map, so a shell that exits at once is
        // still removed after it was added, never before.
        let mut map = self.map.lock().unwrap();
        let shell = cmd.get_argv().first().and_then(|a| Path::new(a).file_name())
            .map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let pair = native_pty_system().openpty(size).map_err(|e| e.to_string())?;
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let killer = child.clone_killer();
        let pid = child.process_id();
        let mut kill_unheard = child.clone_killer();
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;

        let (tx, input_rx) = mpsc::channel::<Vec<u8>>();
        let input = Input { tx, queued: Arc::new(AtomicUsize::new(0)) };
        let queued = Arc::clone(&input.queued);
        std::thread::spawn(move || {
            for bytes in input_rx {
                let written = writer.write_all(&bytes).and_then(|_| writer.flush());
                queued.fetch_sub(bytes.len(), Ordering::Relaxed);
                if written.is_err() {
                    break;
                }
            }
        });

        // The reader and the waiter also record what they saw here, so the
        // forwarder knows about an exit even while output is queued ahead of it.
        let exited: Arc<Mutex<Option<(Option<u32>, Instant)>>> = Arc::default();
        let reader_done = Arc::new(AtomicBool::new(false));

        let (out, out_rx) = mpsc::channel::<Out>();
        let out_reader = out.clone();
        let done = Arc::clone(&reader_done);
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            loop {
                match reader.read(&mut buf) {
                    // EOF, or EIO on Linux once nothing holds the PTY open
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if out_reader.send(Out::Data(buf[..n].to_vec())).is_err() {
                            return;
                        }
                    }
                }
            }
            done.store(true, Ordering::SeqCst);
            let _ = out_reader.send(Out::Eof);
        });
        let exit_state = Arc::clone(&exited);
        std::thread::spawn(move || {
            let code = child.wait().ok().map(|st| st.exit_code());
            *exit_state.lock().unwrap() = Some((code, Instant::now()));
            let _ = out.send(Out::Exited);
        });

        let sessions = Arc::clone(&self.map);
        std::thread::spawn(move || {
            let mut pending = Vec::new();
            let mut listening = true;
            let mut eof = false;
            loop {
                let exit = *exited.lock().unwrap();
                if eof && exit.is_some() {
                    break;
                }
                let msg = match exit {
                    // The shell is gone but something still holds the PTY open, such
                    // as a job it left running: forward output a little longer, then
                    // report the exit even if that job keeps printing.
                    Some((_, at)) if !reader_done.load(Ordering::SeqCst) => {
                        let left = DRAIN_AFTER_EXIT.saturating_sub(at.elapsed());
                        if left.is_zero() {
                            break;
                        }
                        match out_rx.recv_timeout(left) {
                            Ok(m) => m,
                            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
                        }
                    }
                    // Otherwise everything the PTY will ever send is queued or on
                    // its way: forward all of it, up to the end of output.
                    _ => match out_rx.recv() {
                        Ok(m) => m,
                        Err(_) => break,
                    },
                };
                match msg {
                    Out::Data(bytes) => {
                        pending.extend_from_slice(&bytes);
                        let data = take_utf8(&mut pending);
                        if listening && !data.is_empty() && !emit(PtyEvent::Data { data }) {
                            // The window is gone: end its shell rather than leave it running.
                            listening = false;
                            let _ = kill_unheard.kill();
                        }
                    }
                    Out::Eof => eof = true,
                    Out::Exited => {} // only wakes the loop to look at `exited`
                }
            }
            let exit = *exited.lock().unwrap();
            sessions.lock().unwrap().remove(&id);
            if listening {
                emit(PtyEvent::Exit { code: exit.and_then(|(c, _)| c) });
            }
        });

        map.insert(id, Session { owner: owner.to_string(), master: pair.master, input, killer, pid, shell });
        Ok(id)
    }

    /// Queues bytes for the shell and returns at once. Refuses them with
    /// `INPUT_FULL` while a program has left too much of its input unread.
    pub(crate) fn write(&self, id: u32, bytes: Vec<u8>) -> Result<(), String> {
        let input = self.map.lock().unwrap().get(&id).map(|s| s.input.clone()).ok_or("session closed")?;
        let waiting = input.queued.load(Ordering::Relaxed);
        if waiting > 0 && waiting + bytes.len() > MAX_QUEUED_INPUT {
            return Err(INPUT_FULL.into());
        }
        input.queued.fetch_add(bytes.len(), Ordering::Relaxed);
        let len = bytes.len();
        input.tx.send(bytes).map_err(|_| {
            input.queued.fetch_sub(len, Ordering::Relaxed);
            "session closed".to_string()
        })
    }

    pub(crate) fn resize(&self, id: u32, size: PtySize) -> Result<(), String> {
        let map = self.map.lock().unwrap();
        let s = map.get(&id).ok_or("session closed")?;
        s.master.resize(size).map_err(|e| e.to_string())
    }

    /// Ends every session of one window: when it closes, or when its page loads
    /// again and its old shells have nobody left to show them.
    pub(crate) fn kill_owned_by(&self, owner: &str) {
        let ended: Vec<Session> = {
            let mut map = self.map.lock().unwrap();
            let ids: Vec<u32> = map.iter().filter(|(_, s)| s.owner == owner).map(|(id, _)| *id).collect();
            ids.into_iter().filter_map(|id| map.remove(&id)).collect()
        };
        for mut s in ended {
            let _ = s.killer.kill();
        }
    }

    /// The programs running in the foreground of the sessions `ids`, or of every
    /// session when `ids` is None, for the prompt before closing them. A shell at
    /// its prompt, or a program that loses nothing when closed, isn't listed.
    pub(crate) fn running(&self, ids: Option<&[u32]>) -> Vec<String> {
        let map = self.map.lock().unwrap();
        let mut found: Vec<(u32, String)> = map
            .iter()
            .filter(|(id, _)| ids.map_or(true, |ids| ids.contains(id)))
            .filter_map(|(id, s)| s.foreground().map(|name| (*id, name)))
            .collect();
        found.sort();
        found.into_iter().map(|(_, name)| name).collect()
    }

    pub(crate) fn kill(&self, id: u32) {
        let session = self.map.lock().unwrap().remove(&id);
        if let Some(mut s) = session {
            let _ = s.killer.kill();
        }
    }
}

/// Programs that lose nothing when closed, so closing them never asks.
const CLOSE_QUIETLY: &[&str] = &["less", "man", "top", "htop"];

/// Shells, which a shell may `exec` into without anything to lose.
const SHELLS: &[&str] = &["bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "elvish", "xonsh"];

impl Session {
    /// The name of the program in the PTY's foreground, when that isn't the shell.
    /// The foreground process group is the one the terminal sends its input to,
    /// and its id is the pid of the process that leads it.
    fn foreground(&self) -> Option<String> {
        let leader = u32::try_from(self.master.process_group_leader()?).ok()?;
        let name = if Some(leader) == self.pid {
            // Still the shell's process, but `exec vim` keeps the pid and runs
            // something else in it. Linux cuts a name to 15 bytes.
            let name = process_name(leader)?;
            let shell = name == self.shell || (name.len() == 15 && self.shell.starts_with(&name));
            if shell || SHELLS.contains(&name.as_str()) {
                return None;
            }
            name
        } else {
            // The leader can exit before the rest of its group, as in `a | b`.
            process_name(leader).unwrap_or_else(|| "a program".into())
        };
        (!CLOSE_QUIETLY.contains(&name.as_str())).then_some(name)
    }
}

#[cfg(target_os = "linux")]
fn process_name(pid: u32) -> Option<String> {
    let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    let name = comm.trim_end();
    (!name.is_empty()).then(|| name.to_string())
}

#[cfg(target_os = "macos")]
fn process_name(pid: u32) -> Option<String> {
    let mut buf = [0u8; 256];
    let pid = libc::c_int::try_from(pid).ok()?;
    // SAFETY: proc_name writes at most `buf.len()` bytes and returns how many.
    let n = unsafe { libc::proc_name(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    (n > 0).then(|| String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn process_name(_pid: u32) -> Option<String> {
    None
}

fn default_shell() -> String {
    if let Ok(s) = std::env::var("SHELL") {
        if !s.is_empty() {
            return s;
        }
    }
    if cfg!(target_os = "macos") { "/bin/zsh".into() } else { "/bin/bash".into() }
}

/// Writes the shell integration files into the app's data folder once, and
/// returns it. Later shells reuse them, so a shell starting while another one
/// spawns never reads a half-written file.
fn integration_dir(app: &AppHandle) -> Option<PathBuf> {
    static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    DIR.get_or_init(|| {
        let dir = app.path().app_data_dir().ok()?.join("shell");
        std::fs::create_dir_all(&dir).ok()?;
        for (name, body) in [(".zshenv", ZSHENV), ("kerstel.zsh", KERSTEL_ZSH), ("kerstel.bash", KERSTEL_BASH)] {
            std::fs::write(dir.join(name), body).ok()?;
        }
        Some(dir)
    })
    .clone()
}

fn build_command(app: &AppHandle, cwd: &Path) -> CommandBuilder {
    let shell = default_shell();
    let name = Path::new(&shell).file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
    let mut cmd = CommandBuilder::new(&shell);
    let integration = integration_dir(app);

    match (name.as_str(), &integration) {
        ("zsh", Some(dir)) => {
            if let Ok(z) = std::env::var("ZDOTDIR") {
                cmd.env("KERSTEL_USER_ZDOTDIR", z);
            }
            cmd.env("ZDOTDIR", dir);
            cmd.env("KERSTEL_SHELL_DIR", dir);
            cmd.arg("-l");
        }
        ("bash", Some(dir)) => {
            cmd.args(["--rcfile".as_ref(), dir.join("kerstel.bash").as_os_str(), "-i".as_ref()]);
        }
        // Any other shell (fish, nu, …) runs as a plain login shell, without dividers.
        _ => cmd.arg("-l"),
    }

    cmd.cwd(cwd);
    // Put the folder Kerstel installs into first on PATH, so `kerstel` and `ks`
    // work here right after the panel installs them, even before the user's
    // shell profile lists that folder.
    let path = std::env::var("PATH").unwrap_or_default();
    cmd.env("PATH", format!("{}:{}", crate::kerstel::install_dir().display(), path));
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "kerstel-terminal");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    // Apps opened from the macOS Dock start without a locale, which breaks UTF-8.
    if std::env::var("LANG").map(|l| l.is_empty()).unwrap_or(true) {
        cmd.env("LANG", "en_US.UTF-8");
    }
    cmd
}

/// Splits `buf` at the last complete UTF-8 character, so a multi-byte character
/// that straddles two reads is never turned into a replacement glyph.
fn take_utf8(buf: &mut Vec<u8>) -> String {
    let cut = match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => buf.len(),
    };
    let out = String::from_utf8_lossy(&buf[..cut]).into_owned();
    buf.drain(..cut);
    out
}

#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, Sessions>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    on_event: Channel<PtyEvent>,
) -> Result<u32, String> {
    let cwd = cwd.map(PathBuf::from).filter(|p| p.is_dir())
        .or_else(dirs::home_dir).unwrap_or_else(|| PathBuf::from("/"));
    let size = PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
    state.spawn(window.label(), build_command(&app, &cwd), size, move |ev| on_event.send(ev).is_ok())
}

#[tauri::command]
pub fn pty_write(state: State<'_, Sessions>, id: u32, data: String) -> Result<(), String> {
    state.write(id, data.into_bytes())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, Sessions>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    state.resize(id, PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
}

/// Called when a window's page starts, to end shells an earlier load of it left.
#[tauri::command]
pub fn pty_reset_window(window: tauri::Window, state: State<'_, Sessions>) {
    state.kill_owned_by(window.label());
}

/// The programs that closing would end, by name: in the sessions `ids`, or in
/// every window when `ids` is left out (quitting).
#[tauri::command]
pub fn pty_running(state: State<'_, Sessions>, ids: Option<Vec<u32>>) -> Vec<String> {
    state.running(ids.as_deref())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, Sessions>, id: u32) {
    state.kill(id);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn size() -> PtySize {
        PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }
    }

    fn sh(script: &str) -> CommandBuilder {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", script]);
        cmd
    }

    /// Spawns `script` and collects its events until `Exit`, or until `limit`.
    fn run(sessions: &Sessions, script: &str) -> (u32, mpsc::Receiver<PtyEvent>) {
        let (tx, rx) = mpsc::channel();
        let id = sessions.spawn("test", sh(script), size(), move |ev| tx.send(ev).is_ok()).unwrap();
        (id, rx)
    }

    fn until_exit(rx: &mpsc::Receiver<PtyEvent>, limit: Duration) -> (String, Option<Option<u32>>) {
        let deadline = Instant::now() + limit;
        let mut text = String::new();
        while let Ok(ev) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            match ev {
                PtyEvent::Data { data } => text.push_str(&data),
                PtyEvent::Exit { code } => return (text, Some(code)),
            }
        }
        (text, None)
    }

    #[test]
    fn reports_output_then_the_exit_code() {
        let sessions = Sessions::default();
        let (id, rx) = run(&sessions, "printf 'hello'; exit 7");
        let (text, exit) = until_exit(&rx, Duration::from_secs(5));
        assert!(text.contains("hello"), "got {text:?}");
        assert_eq!(exit, Some(Some(7)));
        assert!(sessions.write(id, b"x".to_vec()).is_err(), "the session is gone after exit");
    }

    #[test]
    fn a_background_job_holding_the_pty_does_not_hide_the_exit() {
        let sessions = Sessions::default();
        let (_, rx) = run(&sessions, "sleep 4 & printf 'bye'; exit 3");
        let started = Instant::now();
        let (text, exit) = until_exit(&rx, Duration::from_secs(3));
        assert!(text.contains("bye"), "got {text:?}");
        assert_eq!(exit, Some(Some(3)));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_background_job_that_keeps_printing_does_not_hold_back_the_exit() {
        let sessions = Sessions::default();
        let (tx, rx) = mpsc::channel();
        // A slow listener, so output is always waiting in the queue after the exit.
        let emit = move |ev| {
            std::thread::sleep(Duration::from_millis(2));
            tx.send(ev).is_ok()
        };
        // `set -m` puts the job in its own process group, as an interactive shell
        // does, so it outlives the shell and keeps the PTY open.
        sessions.spawn("test", sh("set -m; yes xxxxxxxxxxxxxxxx & sleep 0.2; exit 5"), size(), emit).unwrap();
        let started = Instant::now();
        let deadline = started + Duration::from_secs(4);
        let mut exit = None;
        while let Ok(ev) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            if let PtyEvent::Exit { code } = ev {
                exit = Some(code);
                break;
            }
        }
        assert_eq!(exit, Some(Some(5)));
        assert!(started.elapsed() < Duration::from_secs(2), "took {:?}", started.elapsed());
    }

    #[test]
    fn writing_to_a_program_that_never_reads_returns_at_once() {
        let sessions = Sessions::default();
        let (id, rx) = run(&sessions, "stty -echo; sleep 30");
        // Far more than a PTY buffer holds: a blocking write would hang here.
        let started = Instant::now();
        for _ in 0..64 {
            sessions.write(id, vec![b'a'; 16 * 1024]).unwrap();
        }
        assert!(started.elapsed() < Duration::from_secs(1));
        // It keeps no more than the limit waiting, and refuses the rest at once.
        let mut refused = false;
        for _ in 0..(MAX_QUEUED_INPUT / (64 * 1024) + 2) {
            if sessions.write(id, vec![b'a'; 64 * 1024]) == Err(INPUT_FULL.to_string()) {
                refused = true;
                break;
            }
        }
        assert!(refused, "input past the limit is refused");
        assert!(started.elapsed() < Duration::from_secs(1));
        sessions.kill(id);
        let (_, exit) = until_exit(&rx, Duration::from_secs(5));
        assert!(exit.is_some(), "a killed session still reports its exit");
    }

    #[test]
    fn input_reaches_the_shell() {
        let sessions = Sessions::default();
        let (id, rx) = run(&sessions, "read line; printf 'got:%s' \"$line\"");
        sessions.write(id, b"ping\r".to_vec()).unwrap();
        let (text, exit) = until_exit(&rx, Duration::from_secs(5));
        assert!(text.contains("got:ping"), "got {text:?}");
        assert_eq!(exit, Some(Some(0)));
    }

    #[test]
    fn closing_a_window_ends_only_its_own_shells() {
        let sessions = Sessions::default();
        let (tx_a, rx_a) = mpsc::channel();
        let (tx_b, rx_b) = mpsc::channel();
        sessions.spawn("w-1", sh("sleep 30"), size(), move |ev| tx_a.send(ev).is_ok()).unwrap();
        let b = sessions.spawn("main", sh("sleep 30"), size(), move |ev| tx_b.send(ev).is_ok()).unwrap();
        sessions.kill_owned_by("w-1");
        let (_, exit_a) = until_exit(&rx_a, Duration::from_secs(5));
        assert!(exit_a.is_some(), "the closed window's shell ended");
        let (_, exit_b) = until_exit(&rx_b, Duration::from_millis(300));
        assert!(exit_b.is_none(), "the other window's shell kept running");
        sessions.kill(b);
    }

    /// Waits until `f` gives what `want` accepts, or fails after five seconds.
    fn eventually<T: std::fmt::Debug>(what: &str, mut f: impl FnMut() -> T, want: impl Fn(&T) -> bool) -> T {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let v = f();
            if want(&v) {
                return v;
            }
            assert!(Instant::now() < deadline, "{what}: still {v:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn names_the_program_running_in_the_foreground() {
        let sessions = Sessions::default();
        let mut cmd = CommandBuilder::new("bash");
        cmd.args(["--norc", "--noprofile", "-i"]);
        cmd.env("PS1", "$ ");
        let (tx, rx) = mpsc::channel();
        let id = sessions.spawn("test", cmd, size(), move |ev| tx.send(ev).is_ok()).unwrap();
        let running = || sessions.running(Some(&[id]));
        let leader = || {
            let map = sessions.map.lock().unwrap();
            let s = &map[&id];
            (s.master.process_group_leader().map(|p| p as u32), s.pid)
        };
        // Reads output until the shell prompts again, so typing never races it.
        let prompt = || {
            let mut seen = String::new();
            while !seen.ends_with("$ ") {
                match rx.recv_timeout(Duration::from_secs(5)) {
                    Ok(PtyEvent::Data { data }) => seen.push_str(&data),
                    other => panic!("no prompt: {other:?} after {seen:?}"),
                }
            }
        };

        // At its prompt, the shell itself is in the foreground.
        prompt();
        assert!(running().is_empty(), "a shell at its prompt asks");
        sessions.write(id, b"sleep 30\r".to_vec()).unwrap();
        eventually("sleep in the foreground", running, |v| v == &["sleep"]);
        assert_eq!(sessions.running(None), vec!["sleep"], "quitting sees every session");
        assert!(sessions.running(Some(&[id + 1])).is_empty(), "other sessions are left out");
        sessions.write(id, vec![3]).unwrap(); // Ctrl+C
        prompt();
        eventually("back at the prompt", running, |v| v.is_empty());

        // A script named less, which Linux names by its file: a program that
        // closes without asking. (macOS names a script by its interpreter.)
        #[cfg(target_os = "linux")]
        {
            let dir = std::env::temp_dir().join(format!("ks-term-fg-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let less = dir.join("less");
            std::fs::write(&less, "#!/bin/sh\nsleep 30\n").unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&less, std::fs::Permissions::from_mode(0o755)).unwrap();
            sessions.write(id, format!("{}\r", less.display()).into_bytes()).unwrap();
            eventually("less in the foreground", leader, |(fg, pid)| fg.is_some() && fg != pid);
            assert!(running().is_empty(), "less closes without asking");
            sessions.write(id, vec![3]).unwrap();
            prompt();
            std::fs::remove_dir_all(&dir).unwrap();
        }

        // `exec` keeps the shell's pid for the program it runs.
        sessions.write(id, b"exec sleep 30\r".to_vec()).unwrap();
        eventually("sleep in place of the shell", running, |v| v == &["sleep"]);
        assert_eq!(leader().0, leader().1, "still the shell's pid");

        sessions.kill(id);
    }

    #[test]
    fn keeps_split_characters_for_the_next_read() {
        let bytes = "héllo ✓".as_bytes();
        let mut buf = bytes[..bytes.len() - 1].to_vec();
        assert_eq!(take_utf8(&mut buf), "héllo ");
        buf.extend_from_slice(&bytes[bytes.len() - 1..]);
        assert_eq!(take_utf8(&mut buf), "✓");
        assert!(buf.is_empty());
    }
}
