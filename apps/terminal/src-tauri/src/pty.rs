//! Pseudo-terminal sessions. Each window tab runs the user's real login shell in
//! a PTY, so everything a normal terminal runs (vim, htop, ssh, prompts) works.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

const ZSHENV: &str = include_str!("../shell/zshenv");
const KERSTEL_ZSH: &str = include_str!("../shell/kerstel.zsh");
const KERSTEL_BASH: &str = include_str!("../shell/kerstel.bash");

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Bytes for the shell. A writer thread owns the PTY's writer, so a program
    /// that stops reading blocks only that thread, never the app or other sessions.
    input: Sender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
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

/// What the reader and waiter threads tell the forwarder.
enum Out {
    Data(Vec<u8>),
    Eof,
    Exited(Option<u32>),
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
        cmd: CommandBuilder,
        size: PtySize,
        mut emit: impl FnMut(PtyEvent) -> bool + Send + 'static,
    ) -> Result<u32, String> {
        // Held until the session is in the map, so a shell that exits at once is
        // still removed after it was added, never before.
        let mut map = self.map.lock().unwrap();
        let pair = native_pty_system().openpty(size).map_err(|e| e.to_string())?;
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let killer = child.clone_killer();
        let mut kill_unheard = child.clone_killer();
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;

        let (input, input_rx) = mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            for bytes in input_rx {
                if writer.write_all(&bytes).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        });

        let (out, out_rx) = mpsc::channel::<Out>();
        let out_reader = out.clone();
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
            let _ = out_reader.send(Out::Eof);
        });
        std::thread::spawn(move || {
            let code = child.wait().ok().map(|st| st.exit_code());
            let _ = out.send(Out::Exited(code));
        });

        let sessions = Arc::clone(&self.map);
        std::thread::spawn(move || {
            let mut pending = Vec::new();
            let mut listening = true;
            let mut eof = false;
            let mut exit: Option<(Option<u32>, Instant)> = None;
            loop {
                let msg = match exit {
                    None => match out_rx.recv() {
                        Ok(m) => m,
                        Err(_) => break,
                    },
                    Some((_, at)) => {
                        let left = DRAIN_AFTER_EXIT.saturating_sub(at.elapsed());
                        match out_rx.recv_timeout(left) {
                            Ok(m) => m,
                            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
                        }
                    }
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
                    Out::Eof => {
                        eof = true;
                        if exit.is_some() {
                            break;
                        }
                    }
                    Out::Exited(code) => {
                        exit = Some((code, Instant::now()));
                        if eof {
                            break;
                        }
                    }
                }
            }
            sessions.lock().unwrap().remove(&id);
            if listening {
                emit(PtyEvent::Exit { code: exit.and_then(|(c, _)| c) });
            }
        });

        map.insert(id, Session { master: pair.master, input, killer });
        Ok(id)
    }

    /// Queues bytes for the shell and returns at once.
    pub(crate) fn write(&self, id: u32, bytes: Vec<u8>) -> Result<(), String> {
        let input = self.map.lock().unwrap().get(&id).map(|s| s.input.clone()).ok_or("session closed")?;
        input.send(bytes).map_err(|_| "session closed".to_string())
    }

    pub(crate) fn resize(&self, id: u32, size: PtySize) -> Result<(), String> {
        let map = self.map.lock().unwrap();
        let s = map.get(&id).ok_or("session closed")?;
        s.master.resize(size).map_err(|e| e.to_string())
    }

    pub(crate) fn kill(&self, id: u32) {
        let session = self.map.lock().unwrap().remove(&id);
        if let Some(mut s) = session {
            let _ = s.killer.kill();
        }
    }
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
    state: State<'_, Sessions>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    on_event: Channel<PtyEvent>,
) -> Result<u32, String> {
    let cwd = cwd.map(PathBuf::from).filter(|p| p.is_dir())
        .or_else(dirs::home_dir).unwrap_or_else(|| PathBuf::from("/"));
    let size = PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
    state.spawn(build_command(&app, &cwd), size, move |ev| on_event.send(ev).is_ok())
}

#[tauri::command]
pub fn pty_write(state: State<'_, Sessions>, id: u32, data: String) -> Result<(), String> {
    state.write(id, data.into_bytes())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, Sessions>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    state.resize(id, PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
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
        let id = sessions.spawn(sh(script), size(), move |ev| tx.send(ev).is_ok()).unwrap();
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
    fn writing_to_a_program_that_never_reads_returns_at_once() {
        let sessions = Sessions::default();
        let (id, rx) = run(&sessions, "stty -echo; sleep 30");
        // Far more than a PTY buffer holds: a blocking write would hang here.
        let started = Instant::now();
        for _ in 0..64 {
            sessions.write(id, vec![b'a'; 16 * 1024]).unwrap();
        }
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
    fn keeps_split_characters_for_the_next_read() {
        let bytes = "héllo ✓".as_bytes();
        let mut buf = bytes[..bytes.len() - 1].to_vec();
        assert_eq!(take_utf8(&mut buf), "héllo ");
        buf.extend_from_slice(&bytes[bytes.len() - 1..]);
        assert_eq!(take_utf8(&mut buf), "✓");
        assert!(buf.is_empty());
    }
}
