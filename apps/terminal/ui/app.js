// Kerstel Terminal window: its tabs, the top bar, shortcuts, the command palette
// and key hints. Each tab holds one pane (pane.js): a terminal and its shell.
(() => {
  "use strict";
  const { invoke } = window.__TAURI__.core;
  const appWindow = window.__TAURI__.window.getCurrentWindow();
  const isMac = /Mac/.test(navigator.userAgent);
  if (isMac) document.body.classList.add("mac");
  const $ = (id) => document.getElementById(id);

  // ---------- preferences (per machine, best effort) ----------
  // Every window shares these, so a save writes only the keys it changes,
  // on top of what is stored now, and never another window's stale copy.
  const readPrefs = () => {
    try { return JSON.parse(localStorage.getItem("kerstel-terminal") || "{}"); } catch { return {}; }
  };
  const prefs = readPrefs();
  const savePrefs = (changes) => {
    const stored = { ...readPrefs(), ...changes };
    Object.assign(prefs, stored);
    try { localStorage.setItem("kerstel-terminal", JSON.stringify(stored)); } catch {}
  };
  const FONT_DEFAULT = 13.5;
  let fontSize = prefs.fontSize || FONT_DEFAULT;

  // ---------- tabs ----------
  let home = "";
  const short = (p) => (home && (p === home || p.startsWith(home + "/")) ? "~" + p.slice(home.length) : p);
  const tabs = new KTTabs.TabList();
  const active = () => tabs.active?.pane ?? null;
  const tabOf = (pane) => tabs.tabs.find((t) => t.pane === pane) ?? null;
  const tabTitle = (tab) => tab.name || tab.pane.title(short);
  const commandDoneListeners = [];

  function newPane(cwd) {
    return new KTPane.Pane({
      host: $("screen"),
      cwd,
      fontSize,
      onChange: () => renderBar(),
      onKey: (e) => appShortcut(e),
      toast,
      onCommandDone: (pane, cmd, code) => {
        const tab = tabOf(pane);
        if (tab) { tabs.mark(tab.id, code === 0); renderBar(); }
        for (const fn of commandDoneListeners) fn(cmd);
      },
    });
  }

  /** Opens a tab after the current one, in the current pane's folder. */
  async function newTab(cwd = active()?.cwd || home || "/") {
    const pane = newPane(cwd);
    tabs.add(pane);
    showActive();
    flash("newTab");
    await pane.start();
  }

  function showActive() {
    const tab = tabs.active;
    for (const t of tabs.tabs) if (t !== tab) t.pane.hide();
    if (!tab) return;
    tab.pane.show();
    tab.pane.focus();
    renderBar();
  }

  function activate(tab) {
    if (!tab) return;
    // Clicking the tab you are on leaves the strip alone, so a double-click
    // lands on the same element twice and opens rename.
    if (tab.id === tabs.activeId) { tab.pane.focus(); return; }
    tabs.activate(tab.id);
    showActive();
  }

  /** Closes a tab (the active one by default). Closing the last tab closes the window. */
  function closeTab(id = tabs.activeId) {
    const tab = tabs.remove(id);
    if (!tab) return;
    tab.pane.dispose();
    if (!tabs.length) { appWindow.close().catch(() => {}); return; }
    showActive();
  }

  /** Opens another window, starting in the current pane's folder. */
  function newWindow() {
    invoke("new_window", { cwd: active()?.cwd || home || null }).catch((e) => toast(`Could not open a window: ${e}`, "bad"));
  }

  function moveTab(delta) {
    const tab = tabs.active;
    if (!tab) return;
    tabs.move(tab.id, tabs.indexOf(tab.id) + delta);
    renderBar();
  }

  // ---------- top bar: where you are, or the tabs once there are two ----------
  let shownTitle = "";
  function renderBar() {
    const tab = tabs.active;
    const pane = tab?.pane;
    const multi = tabs.length > 1;
    $("top").classList.toggle("multi", multi);
    $("where").hidden = multi;
    $("tabs").hidden = !multi;
    if (pane) {
      $("cwd").textContent = short(pane.cwd);
      $("branch").hidden = !pane.branch;
      $("branch").textContent = pane.branch || "";
      const title = tabTitle(tab);
      if (title !== shownTitle) { shownTitle = title; appWindow.setTitle(title).catch(() => {}); }
    }
    if (multi) renderTabs(); else $("tabs").replaceChildren();
  }

  let dragId = null;
  function renderTabs() {
    const strip = $("tabs");
    const els = tabs.tabs.map((tab) => {
      const on = tab.id === tabs.activeId;
      const el = document.createElement("div");
      el.className = "tab" + (on ? " on" : "");
      el.dataset.id = String(tab.id);
      el.draggable = true;
      el.title = short(tab.pane.cwd);
      el.setAttribute("role", "tab");
      el.setAttribute("aria-selected", String(on));
      if (tab.activity) {
        const dot = document.createElement("span");
        dot.className = "tdot " + tab.activity;
        dot.title = tab.activity === "ok" ? "A command finished" : "A command failed";
        el.append(dot);
      }
      const name = document.createElement("span");
      name.className = "tname";
      name.textContent = tabTitle(tab);
      el.append(name);
      if (on && tab.pane.branch) {
        const br = document.createElement("span");
        br.className = "tbranch";
        br.textContent = tab.pane.branch;
        el.append(br);
      }
      const x = document.createElement("button");
      x.className = "tclose";
      x.type = "button";
      x.title = "Close tab";
      x.textContent = "×";
      x.addEventListener("click", (e) => { e.stopPropagation(); closeTab(tab.id); });
      el.append(x);

      el.addEventListener("mousedown", (e) => { if (e.button === 1) e.preventDefault(); });
      el.addEventListener("click", () => activate(tab));
      el.addEventListener("auxclick", (e) => { if (e.button === 1) closeTab(tab.id); });
      el.addEventListener("dragstart", (e) => {
        dragId = tab.id;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(tab.id));
        el.classList.add("dragging");
      });
      el.addEventListener("dragend", () => { dragId = null; renderBar(); });
      el.addEventListener("dragover", (e) => {
        if (dragId == null) return;
        e.preventDefault();
        const after = e.clientX > el.getBoundingClientRect().left + el.offsetWidth / 2;
        el.classList.toggle("drop-before", !after);
        el.classList.toggle("drop-after", after);
      });
      el.addEventListener("dragleave", () => el.classList.remove("drop-before", "drop-after"));
      el.addEventListener("drop", (e) => {
        if (dragId == null) return;
        e.preventDefault();
        const after = e.clientX > el.getBoundingClientRect().left + el.offsetWidth / 2;
        const from = tabs.indexOf(dragId);
        let to = tabs.indexOf(tab.id) + (after ? 1 : 0);
        if (from < to) to -= 1;
        tabs.move(dragId, to);
        dragId = null;
        renderBar();
      });
      return el;
    });
    const add = document.createElement("button");
    add.className = "tadd";
    add.type = "button";
    add.title = `New tab (${CHORDS.newTab})`;
    add.textContent = "+";
    add.addEventListener("click", () => newTab());
    strip.replaceChildren(...els, add);
    strip.querySelector(".tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // Double-click to rename. The strip is listened on, not each tab: the first
  // click of a double-click on another tab rebuilds the tabs under the pointer.
  $("tabs").addEventListener("dblclick", (e) => {
    if (e.target.closest(".tclose")) return;
    const id = Number(e.target.closest(".tab")?.dataset.id);
    const tab = tabs.tabs.find((t) => t.id === id);
    if (tab) openRename(tab);
  });

  // ---------- window actions ----------
  const modLabel = isMac ? "⌘" : "Ctrl⇧";
  document.querySelectorAll("kbd[data-mod]").forEach((k) => (k.textContent = modLabel + k.textContent));
  const hints = $("hints");
  if (prefs.hideHints) hints.classList.add("off");

  function flash(name) {
    const el = hints.querySelector(`[data-hint="${name}"]`);
    if (!el) return;
    el.classList.add("down");
    setTimeout(() => el.classList.remove("down"), 180);
  }
  function zoom(delta) {
    fontSize = delta === 0 ? FONT_DEFAULT : Math.min(28, Math.max(9, fontSize + delta));
    savePrefs({ fontSize });
    for (const t of tabs.tabs) t.pane.setFontSize(fontSize);
    flash("zoom");
  }
  function clearScreen() { active()?.clear(); flash("clear"); }
  async function copy() {
    const text = active()?.selection();
    if (text) { try { await invoke("clipboard_write", { text }); } catch {} }
  }
  async function paste() {
    try { const text = await invoke("clipboard_read"); if (text) active()?.paste(text); } catch {}
  }
  function toggleHints() {
    hints.classList.toggle("off");
    savePrefs({ hideHints: hints.classList.contains("off") });
    active()?.refit();
    flash("toggle");
  }

  const ACTIONS = {
    palette: () => openPalette(),
    kerstel: () => { flash("kerstel"); window.KT.togglePanel?.(); },
    clear: clearScreen,
    copy,
    paste,
    zoomIn: () => zoom(1),
    zoomOut: () => zoom(-1),
    zoomReset: () => zoom(0),
    hints: toggleHints,
    newTab: () => newTab(),
    newWindow,
    close: () => closeTab(),
    nextTab: () => activate(tabs.step(1)),
    prevTab: () => activate(tabs.step(-1)),
    renameTab: () => tabs.active && openRename(tabs.active),
    moveTabLeft: () => moveTab(-1),
    moveTabRight: () => moveTab(1),
  };
  for (let n = 1; n <= 9; n++) ACTIONS["tab" + n] = () => activate(tabs.go(n));

  // How each action's keys read, for the palette and tooltips.
  const CHORDS = isMac
    ? { palette: "⌘K", kerstel: "⌘J", clear: "⌘L", zoomIn: "⌘+", zoomOut: "⌘−", zoomReset: "⌘0", hints: "⌘/",
        newTab: "⌘T", newWindow: "⌘N", close: "⌘W", nextTab: "⌘⇧]", prevTab: "⌘⇧[" }
    : { palette: "Ctrl⇧K", kerstel: "Ctrl⇧J", clear: "Ctrl⇧L", zoomIn: "Ctrl⇧+", zoomOut: "Ctrl⇧−", zoomReset: "Ctrl⇧0", hints: "Ctrl⇧/",
        newTab: "Ctrl⇧T", newWindow: "Ctrl⇧N", close: "Ctrl⇧W", nextTab: "Ctrl PgDn", prevTab: "Ctrl PgUp" };
  const tabChord = (i, last) => (i < 8 ? `${modLabel}${i + 1}` : last ? `${modLabel}9` : "");

  // A shortcut can arrive twice on macOS, as a key and from the app's menu.
  let lastRun = { action: "", source: "", at: 0 };
  function run(action, source) {
    const now = performance.now();
    if (lastRun.action === action && lastRun.source !== source && now - lastRun.at < 250) return;
    lastRun = { action, source, at: now };
    ACTIONS[action]?.();
  }

  /**
   * The app action for a key, or null when the key belongs to the shell. On macOS
   * the modifier is ⌘. On Linux it is Ctrl+Shift, because each plain Ctrl+letter
   * already does something in the shell. Letters match by the character, so other
   * layouts work; digits and brackets match by the key's position.
   */
  function actionFor(e) {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const c = e.code;
    if (k === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey) return e.shiftKey ? "prevTab" : "nextTab";
    if (!isMac && e.ctrlKey && !e.shiftKey && !e.metaKey && !e.altKey) {
      if (k === "PageDown") return "nextTab";
      if (k === "PageUp") return "prevTab";
    }
    const mod = isMac ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey;
    if (!mod) return null;
    const shifted = isMac && e.shiftKey; // on Linux, Shift is part of the modifier
    if (!shifted && /^Digit[1-9]$/.test(c)) return "tab" + c.slice(5);
    if (shifted) {
      if (c === "BracketRight") return "nextTab";
      if (c === "BracketLeft") return "prevTab";
      if (k === "p") return "palette";
      if (k === "+" || k === "=") return "zoomIn"; // ⌘+ is ⌘⇧= on most layouts
      if (k === "_" || k === "-") return "zoomOut";
      return null;
    }
    switch (k) {
      case "k": return "palette";
      case "p": return isMac ? null : "palette";
      case "j": return "kerstel";
      case "l": return "clear";
      case "c": return isMac ? null : "copy";   // macOS uses the native copy event
      case "v": return isMac ? null : "paste";  // macOS uses the native paste event
      case "t": return "newTab";
      case "n": return "newWindow";
      case "w": return "close";
      case "=": case "+": return "zoomIn";
      case "-": case "_": return "zoomOut";
      case "0": case ")": return "zoomReset";
      case "/": case "?": return "hints";
    }
    if (c === "Digit0") return "zoomReset";
    return null;
  }

  /** For keys typed in a terminal: true when the key belongs to the app, not the shell. */
  function appShortcut(e) {
    const action = actionFor(e);
    if (!action) {
      if (e.type === "keydown" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === "ArrowUp") flash("up");
      }
      return false;
    }
    if (e.type === "keydown") run(action, "key");
    e.preventDefault();
    return true;
  }

  // Keys typed outside a terminal (the tab strip, the Kerstel panel) still switch
  // and open tabs. Clearing, copying and pasting stay with the focused field.
  const ANYWHERE = new Set(["palette", "kerstel", "zoomIn", "zoomOut", "zoomReset", "hints", "newTab", "newWindow", "close", "nextTab", "prevTab",
    "tab1", "tab2", "tab3", "tab4", "tab5", "tab6", "tab7", "tab8", "tab9"]);
  document.addEventListener("keydown", (e) => {
    if (e.target.closest?.(".xterm") || e.target === palIn) return;
    const action = actionFor(e);
    if (!action || !ANYWHERE.has(action)) return;
    e.preventDefault();
    run(action, "key");
  });

  // macOS: the app's menus send their items here.
  window.__TAURI__.webviewWindow?.getCurrentWebviewWindow().listen("menu", (e) => run(String(e.payload), "menu")).catch(() => {});

  // ---------- command palette ----------
  const pal = $("pal"), palIn = $("palIn"), palList = $("palList");
  const PALETTE_ACTIONS = [
    ["New tab", "newTab"], ["New window", "newWindow"], ["Close tab", "close"], ["Next tab", "nextTab"], ["Previous tab", "prevTab"],
    ["Rename tab…", "renameTab"], ["Move tab left", "moveTabLeft"], ["Move tab right", "moveTabRight"],
    ["Kerstel panel", "kerstel"], ["Kerstel: add a secret", null, () => window.KT.addSecret?.()],
    ["Clear screen", "clear"], ["Bigger text", "zoomIn"], ["Smaller text", "zoomOut"], ["Reset text size", "zoomReset"],
    ["Show or hide key hints", "hints"],
  ];
  const COMMON = [
    ["List files", "ls -la"], ["Git status", "git status"], ["Git log", "git log --oneline -20"],
    ["Kerstel: list secrets", "ks ls"], ["Kerstel: check setup", "ks doctor"], ["Kerstel: open vault UI", "ks ui"],
  ];
  let items = [], sel = 0;
  let renaming = null; // the tab being renamed, while the palette asks for a name

  function paletteItems(q) {
    if (renaming) {
      return [["Rename tab", [{ label: q.trim() ? `Name it “${q.trim()}”` : "Use the folder name", code: "↵", rename: true }]]];
    }
    q = q.trim().toLowerCase();
    const match = (s) => !q || s.toLowerCase().includes(q);
    const groups = [];
    const recent = (active()?.history ?? []).filter(match).slice(0, 6).map((c) => ({ label: c, code: "", insert: c }));
    if (recent.length) groups.push(["Recent", recent]);
    if (tabs.length > 1) {
      const list = tabs.tabs
        .map((t, i) => ({ t, i, label: tabTitle(t) }))
        .filter(({ label, t }) => match(label + " " + t.pane.cwd))
        .map(({ t, i, label }) => ({
          label: (t.id === tabs.activeId ? "● " : "") + label,
          code: tabChord(i, i === tabs.length - 1),
          run: () => activate(t),
        }));
      if (list.length) groups.push(["Tabs", list]);
    }
    const common = COMMON.filter(([l, c]) => match(l + " " + c)).map(([l, c]) => ({ label: l, code: c, insert: c }));
    if (common.length) groups.push(["Commands", common]);
    const acts = PALETTE_ACTIONS.filter(([l]) => match(l)).map(([label, action, fn]) => ({
      label, code: CHORDS[action] || "", run: fn || (() => run(action, "palette")),
    }));
    if (acts.length) groups.push(["Window", acts]);
    return groups;
  }
  function renderPalette() {
    const groups = paletteItems(palIn.value);
    items = groups.flatMap(([, list]) => list);
    sel = Math.min(sel, Math.max(0, items.length - 1));
    palList.replaceChildren();
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "palempty";
      empty.textContent = "Nothing matches. Press Enter to type it as a command.";
      palList.append(empty);
      return;
    }
    let i = 0;
    for (const [title, list] of groups) {
      const g = document.createElement("div");
      g.className = "palgroup"; g.textContent = title;
      palList.append(g);
      for (const it of list) {
        const row = document.createElement("div");
        const idx = i++;
        row.className = "palitem" + (idx === sel ? " on" : "");
        const label = document.createElement("span"); label.textContent = it.label;
        const code = document.createElement("code"); code.textContent = it.code;
        row.append(label, code);
        row.onmouseenter = () => { sel = idx; markSelected(); };
        row.onclick = () => choose(idx);
        palList.append(row);
      }
    }
  }
  function markSelected() {
    palList.querySelectorAll(".palitem").forEach((r, i) => r.classList.toggle("on", i === sel));
    palList.querySelectorAll(".palitem")[sel]?.scrollIntoView({ block: "nearest" });
  }
  function openPalette() {
    flash("palette");
    renaming = null;
    palIn.placeholder = "Search commands…";
    pal.hidden = false; palIn.value = ""; sel = 0;
    renderPalette(); palIn.focus();
  }
  function openRename(tab) {
    renaming = tab;
    palIn.placeholder = "Tab name";
    pal.hidden = false; palIn.value = tab.name; sel = 0;
    renderPalette(); palIn.focus(); palIn.select();
  }
  function closePalette() { pal.hidden = true; renaming = null; active()?.focus(); }
  function choose(i) {
    const it = items[i];
    const typed = palIn.value.trim();
    const tab = renaming;
    closePalette();
    if (tab) { tabs.rename(tab.id, typed); renderBar(); return; }
    if (!it) { if (typed) active()?.paste(typed); return; }
    if (it.run) it.run();
    else active()?.paste(it.insert); // inserted at the prompt, never run: you press Enter
  }
  palIn.addEventListener("input", () => { sel = 0; renderPalette(); });
  palIn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); sel = (sel + 1) % Math.max(1, items.length); markSelected(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); sel = (sel - 1 + items.length) % Math.max(1, items.length); markSelected(); }
    else if (e.key === "Enter") { e.preventDefault(); choose(sel); }
    else if (e.key === "Escape" || actionFor(e) === "palette") { e.preventDefault(); closePalette(); }
  });
  pal.addEventListener("mousedown", (e) => { if (e.target === pal) closePalette(); });

  // ---------- shared with kerstel.js ----------
  let toastTimer = 0;
  function toast(text, kind = "") {
    const el = $("toast");
    el.textContent = text;
    el.className = "toast " + kind;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 3200);
  }
  /** Types a command at the prompt of the tab in view and runs it, so you see its output and answer its prompts. */
  function runInTerminal(command) {
    const why = active() ? active().run(command) : "Open a tab first.";
    if (why) { toast(why); return false; }
    return true;
  }
  window.KT = {
    invoke, toast, runInTerminal, prefs, savePrefs, modLabel,
    firstWindow: appWindow.label === "main", // the window that opens at launch
    onCommandDone: (fn) => commandDoneListeners.push(fn),
    refit: () => active()?.refit(),
    focusTerminal: () => active()?.focus(),
  };

  // ---------- start ----------
  // A window opened with ⌘N gets its folder from Rust, in __KT_START__.
  (async () => {
    try { home = await invoke("home_dir"); } catch {}
    // After a reload of this page, end the shells its earlier load left behind.
    await invoke("pty_reset_window").catch(() => {});
    await newTab(window.__KT_START__?.cwd || home || "/");
  })();
})();
