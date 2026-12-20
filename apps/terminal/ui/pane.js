// One terminal pane: an xterm.js view, and the user's shell running in a PTY on
// the Rust side. Shell integration (OSC 133 + OSC 7) tells the pane where each
// command starts and ends, so it can add quiet dividers and an exit status per
// command. A window holds one pane per tab; app.js decides which one is shown.
(() => {
  "use strict";
  const { invoke, Channel } = window.__TAURI__.core;

  const THEME = {
    background: "#00000000", foreground: "#ececef", cursor: "#4ade80", cursorAccent: "#202124",
    selectionBackground: "rgba(74, 222, 128, 0.25)",
    black: "#2b2c30", red: "#f87171", green: "#4ade80", yellow: "#fbbf24",
    blue: "#7aa2ff", magenta: "#c084fc", cyan: "#5eead4", white: "#d4d4d8",
    brightBlack: "#6b6b70", brightRed: "#fca5a5", brightGreen: "#86efac", brightYellow: "#fde68a",
    brightBlue: "#a5c0ff", brightMagenta: "#d8b4fe", brightCyan: "#99f6e4", brightWhite: "#ffffff",
  };

  // Search highlights. xterm takes decoration colours only as #RRGGBB.
  const FIND_COLORS = {
    matchBackground: "#2c3d31", matchOverviewRuler: "#4ade80",
    activeMatchBackground: "#3f7a52", activeMatchBorder: "#4ade80", activeMatchColorOverviewRuler: "#4ade80",
  };

  function fmtDuration(ms) {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    const m = Math.floor(ms / 60000);
    return `${m}m ${Math.round((ms % 60000) / 1000)}s`;
  }

  class Pane {
    /**
     * @param {object} o
     * @param {HTMLElement} o.host  where the pane's element goes
     * @param {string} o.cwd        the folder its shell starts in
     * @param {number} o.fontSize
     * @param {(pane: Pane) => void} o.onChange   its folder, branch or title changed
     * @param {(pane: Pane, cmd: string, code: number, ms: number) => void} o.onCommandDone
     * @param {(pane: Pane) => void} [o.onFocus]
     * @param {(e: KeyboardEvent, pane: Pane) => boolean} o.onKey  true when the key belongs to the app
     * @param {(text: string, kind?: string) => void} o.toast
     * @param {(e: MouseEvent, target: string, pane: Pane) => void} o.onLink  a link was clicked
     * @param {(e: MouseEvent, target: string, shown: string) => void} o.onLinkHover
     * @param {() => void} o.onLinkLeave
     * @param {(pane: Pane, block: object) => void} o.onCopyBlock  a command's ✓ or ✕ was clicked
     */
    constructor(o) {
      this.o = o;
      this.cwd = o.cwd || "";
      this.branch = null;
      this.programTitle = ""; // set by a running program (OSC 0/2), e.g. vim or ssh
      this.history = [];      // this pane's recent commands, newest first
      this.running = null;    // { marker, cmd, start, out }
      this.blocks = [];       // finished commands: { cmd, code, at, out, end, tail } (markers)
      this.prompts = [];      // a marker at each prompt, for jumping between them
      this.lastDivider = -1;  // buffer line of the last divider, to avoid doubles
      this.session = null;
      this.exited = false;
      this.disposed = false;
      this.pending = [];

      // The pane is a flex item with no padding, so its size is exactly its share
      // of the split; the terminal sits inset inside it.
      this.el = document.createElement("div");
      this.el.className = "pane";
      this.inner = document.createElement("div");
      this.inner.className = "term";
      this.el.append(this.inner);
      o.host.append(this.el);
      const term = (this.term = new Terminal({
        allowProposedApi: true,
        fontFamily: '"JetBrains Mono", "SF Mono", Menlo, "DejaVu Sans Mono", monospace',
        fontSize: o.fontSize,
        lineHeight: 1.3,
        cursorBlink: true,
        cursorStyle: "bar",
        cursorWidth: 2,
        scrollback: 10000,
        macOptionIsMeta: true,
        allowTransparency: true,
        theme: THEME,
        // OSC 8 hyperlinks. Only http, https and file links are opened, by Rust.
        linkHandler: {
          allowNonHttpProtocols: true,
          activate: (e, uri) => o.onLink(e, uri, this),
          hover: (e, uri, range) => o.onLinkHover(e, uri, this.textIn(range)),
          leave: () => o.onLinkLeave(),
        },
      }));
      this.fitAddon = new FitAddon.FitAddon();
      term.loadAddon(this.fitAddon);
      this.search = new SearchAddon.SearchAddon({ highlightLimit: 2000 });
      term.loadAddon(this.search);
      this.search.onDidChangeResults((r) => o.onFindResults?.(this, r));
      term.loadAddon(new WebLinksAddon.WebLinksAddon((e, uri) => o.onLink(e, uri, this), {
        hover: (e, uri) => o.onLinkHover(e, uri, uri),
        leave: () => o.onLinkLeave(),
      }));
      this.pathCache = new Map(); // "folder\0word" -> { ok, at }
      term.registerLinkProvider({ provideLinks: (y, done) => this.pathLinks(y, done) });
      term.open(this.inner);
      term.textarea?.addEventListener("focus", () => o.onFocus?.(this));
      term.attachCustomKeyEventHandler((e) => !o.onKey(e, this));
      this.listen();

      term.onData((data) => {
        if (this.exited) {
          if (data === "\r") this.restart();
          return;
        }
        this.send(data);
      });
      term.onResize(({ cols, rows }) => {
        if (this.session != null) invoke("pty_resize", { id: this.session, cols, rows }).catch(() => {});
      });
      // A program's own title (OSC 0/2) names the tab while it runs. Prompts often
      // set one too; those are ignored, so an idle tab keeps its folder name.
      term.onTitleChange((title) => {
        if (!this.running) return;
        this.programTitle = title;
        o.onChange(this);
      });
      this.resizer = new ResizeObserver(() => this.refit());
      this.resizer.observe(this.el);
    }

    // ---------- what the shell tells us ----------
    listen() {
      const term = this.term;
      term.parser.registerOscHandler(7, (data) => {
        // file://host/path. Not parsed with URL(): a "#" or "?" in a folder name would cut the path.
        const m = /^file:\/\/[^/]*(\/.*)$/.exec(data);
        if (!m) return true;
        let path = m[1];
        try { path = decodeURIComponent(path); } catch {}
        this.setCwd(path);
        return true;
      });

      // OSC 6973;cmd;<base64> is sent by our hooks just before a command runs.
      term.parser.registerOscHandler(6973, (data) => {
        const [kind, b64] = data.split(";");
        if (kind !== "cmd") return true;
        let cmd = "";
        try { cmd = new TextDecoder().decode(Uint8Array.from(atob(b64 || ""), (c) => c.charCodeAt(0))).trim(); } catch {}
        // The command line was just echoed, so it sits one row above the cursor.
        this.running = { marker: term.registerMarker(-1), cmd, start: performance.now() };
        if (cmd) {
          const h = this.history;
          const i = h.indexOf(cmd);
          if (i >= 0) h.splice(i, 1);
          h.unshift(cmd);
          h.length = Math.min(h.length, 50);
        }
        return true;
      });

      term.parser.registerOscHandler(133, (data) => {
        const [kind, arg] = data.split(";");
        if (kind === "A") {
          const at = term.registerMarker(0);
          if (at) {
            this.prompts = this.prompts.filter((m) => !m.isDisposed).slice(-1999);
            this.prompts.push(at);
          }
          // A new prompt: draw a hairline above it, but only after a command ran.
          const line = term.buffer.active.baseY + term.buffer.active.cursorY;
          if (this.history.length && line !== this.lastDivider && line > 0) {
            this.lastDivider = line;
            const marker = term.registerMarker(0);
            const deco = marker && term.registerDecoration({ marker, width: term.cols, layer: "bottom" });
            deco?.onRender((el) => { el.classList.add("ks-divider"); el.style.width = "100%"; });
          }
          this.clearProgramTitle();
        } else if (kind === "C" && this.running) {
          this.running.out = term.registerMarker(0); // the command's output starts here
        } else if (kind === "D" && this.running) {
          const ran = this.running;
          const code = Number(arg ?? 0);
          const ms = performance.now() - ran.start;
          const block = { cmd: ran.cmd, code, at: ran.marker, out: ran.out, end: term.registerMarker(0), tail: this.tailHere() };
          this.blocks = this.blocks.filter((b) => !b.at?.isDisposed).slice(-499);
          this.blocks.push(block);
          this.showStatus(ran, code, ms, block);
          this.running = null;
          this.clearProgramTitle();
          this.o.onCommandDone(this, ran.cmd, code, ms);
        }
        return true;
      });
    }

    clearProgramTitle() {
      if (!this.programTitle) return;
      this.programTitle = "";
      this.o.onChange(this);
    }

    showStatus({ marker }, code, ms, block) {
      const term = this.term;
      if (!marker || marker.isDisposed) return;
      // Never cover the command itself: drop the duration, then the mark, when the line is long.
      const used = term.buffer.active.getLine(marker.line)?.translateToString(true).length ?? 0;
      const room = term.cols - used - 1;
      const full = 16, short = code === 0 ? 2 : 5;
      if (room < short) return;
      const width = room >= full ? full : short;
      const deco = term.registerDecoration({ marker, anchor: "right", x: 0, width, layer: "top" });
      deco?.onRender((el) => {
        if (el.dataset.done) return;
        el.dataset.done = "1";
        el.className += " ks-status"; // pinned to the right edge in style.css
        const ok = code === 0;
        const mark = `<span class="${ok ? "ok" : "bad"}">${ok ? "✓" : "✕ " + code}</span>`;
        el.innerHTML = width === full ? `<span>${fmtDuration(ms)}</span>${mark}` : mark;
        // Clicking the mark copies the command's output.
        const m = el.lastElementChild;
        m.classList.add("ks-mark");
        m.title = "Copy this command's output";
        m.addEventListener("mousedown", (e) => { e.stopPropagation(); e.preventDefault(); });
        m.addEventListener("click", (e) => { e.stopPropagation(); this.o.onCopyBlock(this, block); });
      });
    }

    async setCwd(path) {
      this.cwd = path;
      this.o.onChange(this);
      let branch = null;
      try { branch = await invoke("git_branch", { cwd: path }); } catch {}
      if (this.cwd !== path || this.disposed) return; // moved on meanwhile
      this.branch = branch || null;
      this.o.onChange(this);
    }

    // ---------- file paths ----------
    /**
     * Links for the words on buffer line `y` (1-based) that are files or folders
     * that exist. Rows that wrap are read as one line, so a long path that runs
     * onto the next row is still one path.
     */
    async pathLinks(y, done) {
      const buf = this.term.buffer.active;
      if (!buf.getLine(y - 1) || this.disposed) return done(undefined);
      let first = y - 1;
      while (first > 0 && y - 1 - first < 20 && buf.getLine(first)?.isWrapped) first--;
      let last = y - 1;
      while (last - first < 40 && buf.getLine(last + 1)?.isWrapped) last++;
      // The joined text, and the cell each character sits in (wide characters take two).
      let text = "";
      const cells = [];
      for (let row = first; row <= last; row++) {
        const line = buf.getLine(row);
        for (let x = 0; x < line.length; x++) {
          const cell = line.getCell(x);
          if (!cell || cell.getWidth() === 0) continue;
          const chars = cell.getChars() || " ";
          for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: row + 1 });
          text += chars;
        }
      }
      // Only the words that touch line y.
      const found = KTPaths.candidates(text).filter((c) => cells[c.start].y <= y && cells[c.end - 1].y >= y);
      if (!found.length) return done(undefined);
      const cwd = this.cwd;
      const key = (w) => cwd + "\0" + w;
      const fresh = (w) => performance.now() - (this.pathCache.get(key(w))?.at ?? -1e9) < 5000;
      const unknown = found.filter((c) => !fresh(c.text));
      // One question to Rust at a time: a slow disk must not pile them up.
      if (unknown.length && !this.pathAsking) {
        this.pathAsking = true;
        let ok = [];
        try { ok = await invoke("paths_exist", { cwd, candidates: unknown.map((c) => c.text) }); } catch {}
        this.pathAsking = false;
        const at = performance.now();
        unknown.forEach((c, i) => this.pathCache.set(key(c.text), { ok: !!ok[i], at }));
        if (this.pathCache.size > 2000) this.pathCache.clear();
      }
      const links = found
        .filter((c) => fresh(c.text) && this.pathCache.get(key(c.text)).ok)
        .map((c) => ({
          range: { start: cells[c.start], end: cells[c.end - 1] },
          text: c.text,
          activate: (e, t) => this.o.onLink(e, t, this),
          hover: (e, t) => this.o.onLinkHover(e, t, t),
          leave: () => this.o.onLinkLeave(),
        }));
      done(links.length ? links : undefined);
    }

    // ---------- commands as blocks ----------
    // Commands run on the normal screen, so their marks and text are read from
    // it, even while a full-screen program such as vim has the other one.

    /** True while a full-screen program (vim, less, htop) is showing. */
    get fullScreen() { return this.term.buffer.active.type === "alternate"; }

    /**
     * How many characters of the cursor's line come before the cursor: the part
     * of output with no final newline that shares its line with the next prompt.
     */
    tailHere() {
      const b = this.term.buffer.normal;
      if (b.cursorX === 0) return 0;
      const row = b.baseY + b.cursorY;
      let start = row;
      while (start > 0 && b.getLine(start)?.isWrapped) start--;
      let text = "";
      for (let r = start; r < row; r++) text += b.getLine(r)?.translateToString(false) ?? "";
      text += b.getLine(row)?.translateToString(false, 0, b.cursorX) ?? "";
      return text.length;
    }

    /** The lines a finished command's output covers, or null. */
    outputRange(block) {
      const line = (m) => (m && !m.isDisposed ? m.line : -1);
      return KTBlocks.outputRange(line(block.out), line(block.end), block.tail);
    }

    /** A finished command's output, as lines of text (empty when it printed nothing). */
    output(block) {
      const r = this.outputRange(block);
      return r ? KTBlocks.readLines(this.term.buffer.normal, r.first, r.last, r.tail) : [];
    }

    /** The last command that finished and is still in the scrollback. */
    lastBlock() {
      for (let i = this.blocks.length - 1; i >= 0; i--) if (!this.blocks[i].at?.isDisposed) return this.blocks[i];
      return null;
    }

    /** The command at or above the last prompt in view. */
    blockInView() {
      const b = this.term.buffer.normal;
      const bottom = b.viewportY + this.term.rows - 1;
      for (let i = this.blocks.length - 1; i >= 0; i--) {
        const at = this.blocks[i].at;
        if (at && !at.isDisposed && at.line <= bottom) return this.blocks[i];
      }
      return null;
    }

    /** Selects a command's output, scrolling to it if needed. False when it printed nothing. */
    selectOutput(block) {
      const r = !this.fullScreen && block && this.outputRange(block);
      if (!r) return false;
      if (r.tail === undefined) this.term.selectLines(r.first, r.last);
      else {
        // Stop before the prompt that shares the last line.
        const end = KTBlocks.tailEnd(this.term.buffer.normal, r.first, r.last, r.tail, this.term.cols);
        this.term.select(0, r.first, (end.row - r.first) * this.term.cols + end.x);
      }
      const b = this.term.buffer.normal;
      if (r.first < b.viewportY || r.first > b.viewportY + this.term.rows - 1) this.term.scrollToLine(r.first);
      return true;
    }

    /** Scrolls to the prompt above (-1) or below (1) the top of the view. */
    jumpToPrompt(dir) {
      if (this.fullScreen) return;
      const lines = this.prompts.filter((m) => !m.isDisposed).map((m) => m.line);
      const top = this.term.buffer.active.viewportY;
      const line = dir < 0 ? KTBlocks.promptAbove(lines, top) : KTBlocks.promptBelow(lines, top);
      if (line === null) { if (dir > 0) this.term.scrollToBottom(); return; }
      this.term.scrollToLine(line);
    }

    /** The text the terminal shows in a range (1-based, end inclusive). */
    textIn(range) {
      const b = this.term.buffer.active;
      let s = "";
      for (let y = range.start.y; y <= range.end.y; y++) {
        const line = b.getLine(y - 1);
        if (!line) break;
        s += line.translateToString(true, y === range.start.y ? range.start.x - 1 : 0, y === range.end.y ? range.end.x : line.length);
      }
      return s;
    }

    // ---------- the shell ----------
    async start() {
      this.exited = false;
      const onEvent = new Channel();
      onEvent.onmessage = (ev) => {
        if (this.disposed) return;
        if (ev.kind === "data") this.term.write(ev.data);
        else if (ev.kind === "exit") {
          this.exited = true;
          this.session = null;
          this.running = null; // a shell that exits mid-command never sends its end mark
          this.pending.length = 0;
          this.clearProgramTitle();
          this.term.write(`\r\n\x1b[90m[Process exited${ev.code != null ? " with code " + ev.code : ""}. Press Enter to start a new shell.]\x1b[0m\r\n`);
        }
      };
      this.refit();
      const { cols, rows } = this.term;
      let id;
      try {
        id = await invoke("pty_spawn", { cols, rows, cwd: this.cwd || null, onEvent });
      } catch (e) {
        this.exited = true;
        this.term.write(`\x1b[31mCould not start a shell: ${e}\x1b[0m\r\nPress Enter to try again.\r\n`);
        return;
      }
      if (this.disposed) { invoke("pty_kill", { id }).catch(() => {}); return; }
      if (this.exited) return; // it exited before we heard back
      this.session = id;
      // A resize while the shell was starting had no session to go to.
      if (this.term.cols !== cols || this.term.rows !== rows) {
        invoke("pty_resize", { id, cols: this.term.cols, rows: this.term.rows }).catch(() => {});
      }
      while (this.pending.length) this.send(this.pending.shift());
    }

    restart() {
      this.term.reset();
      this.history.length = 0;
      this.running = null;
      this.lastDivider = -1;
      this.start();
    }

    send(data) {
      if (this.session == null) { this.pending.push(data); return; }
      invoke("pty_write", { id: this.session, data }).catch((e) => {
        // The program has left megabytes of input unread; the rest is dropped.
        if (String(e) === "input_full") this.o.toast("This program isn't reading its input, so the rest was not sent.", "bad");
      });
    }

    /** Types a command at the prompt and runs it. Returns why it couldn't, or null. */
    run(command) {
      if (this.exited || this.session == null) return "Start a shell first: press Enter in the terminal.";
      if (this.running) return "Finish the running command first.";
      this.send("\x15" + command + "\r"); // Ctrl+U clears anything half-typed
      this.focus();
      return null;
    }

    // ---------- view ----------
    /** The tab title: a running program's own title, or the folder's name. */
    title(short) {
      if (this.programTitle) return this.programTitle;
      return short(this.cwd).split("/").filter(Boolean).pop() || "/";
    }
    get visible() { return !this.el.hidden && this.el.isConnected && this.el.clientWidth > 0; }
    show() { this.el.hidden = false; this.refit(); }
    hide() { this.el.hidden = true; }
    refit() { if (this.visible) { try { this.fitAddon.fit(); } catch {} } }
    focus() { this.term.focus(); }
    paste(text) { this.term.paste(text); }
    setFontSize(size) { this.term.options.fontSize = size; this.refit(); }
    clear() {
      this.term.clear();
      this.lastDivider = -1;
      if (!this.exited) this.send("\x0c"); // let the shell redraw its prompt; never queue it for the next shell
    }
    selection() { return this.term.hasSelection() ? this.term.getSelection() : ""; }

    /**
     * Finds `query` in the scrollback, highlighting every match, and selects the
     * next (or previous) one. Throws on a bad regular expression.
     */
    find(query, { caseSensitive = false, regex = false, back = false, incremental = false } = {}) {
      const opts = { caseSensitive, regex, incremental, decorations: FIND_COLORS };
      return back ? this.search.findPrevious(query, opts) : this.search.findNext(query, opts);
    }
    clearFind() {
      this.search.clearDecorations();
      this.term.clearSelection();
    }

    /** Ends the shell and removes the pane. */
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      if (this.session != null) invoke("pty_kill", { id: this.session }).catch(() => {});
      this.session = null;
      this.resizer.disconnect();
      this.term.dispose();
      this.el.remove();
    }
  }

  window.KTPane = { Pane };
})();
