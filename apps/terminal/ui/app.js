// Kerstel Terminal window: its tabs and their split panes, the top bar, shortcuts,
// the command palette and key hints. Each tab holds a layout (layout.js) of panes
// (pane.js), and each pane is a terminal and its shell.
(() => {
  "use strict";
  const { invoke } = window.__TAURI__.core;
  const appWindow = window.__TAURI__.window.getCurrentWindow();
  const isMac = /Mac/.test(navigator.userAgent);
  // The quick terminal (quick.rs): shown and hidden by a global shortcut, never
  // saved for reopening.
  const quick = window.__KT_START__?.quick === true;
  if (quick) document.body.classList.add("quick");
  if (isMac) document.body.classList.add("mac");
  const $ = (id) => document.getElementById(id);

  // ---------- preferences (per machine, best effort) ----------
  // Every window shares these, so a save writes only the keys it changes,
  // on top of what is stored now, and never another window's stale copy.
  const readPrefs = () => {
    try { return JSON.parse(localStorage.getItem("kerstel-terminal") || "{}"); } catch { return {}; }
  };
  const prefs = readPrefs();
  // As this page found them, before the Kerstel panel notes its first run: an
  // earlier version's, to bring into settings.json (start, below).
  const earlierPrefs = { ...prefs };
  const savePrefs = (changes) => {
    const stored = { ...readPrefs(), ...changes };
    Object.assign(prefs, stored);
    try { localStorage.setItem("kerstel-terminal", JSON.stringify(stored)); } catch {}
  };
  // ---------- settings ----------
  // Rust keeps them in settings.json and sends every window a `settings` event
  // when one changes, so all windows look and behave alike (applySettings).
  let settings = { fontFamily: "", fontSize: KTSettings.SIZE_DEFAULT, appearance: "system", optionAsMeta: true, notifyAfter: 10, reopen: true, hints: true, checkUpdates: true };
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
  const themeName = () => KTTheme.resolve(settings.appearance, systemDark.matches);
  let shownTheme = themeName(); // what the panes show, to tell when the system switched
  /** What a pane takes from the settings: its colours, font and Option key. */
  const look = () => ({ colors: KTTheme.of(themeName()), fontFamily: KTSettings.fontStack(settings.fontFamily), optionAsMeta: settings.optionAsMeta });
  document.documentElement.dataset.theme = themeName();

  // ---------- tabs ----------
  let home = "";
  const short = (p) => (home && (p === home || p.startsWith(home + "/")) ? "~" + p.slice(home.length) : p);
  const tabs = new KTTabs.TabList();
  /** The pane with the focus, in the tab in view. */
  const active = () => tabs.active?.layout.focused ?? null;
  const tabOf = (pane) => tabs.tabs.find((t) => t.layout.has(pane)) ?? null;
  const tabTitle = (tab) => tab.name || tab.layout.focused.title(short);
  const everyPane = () => tabs.tabs.flatMap((t) => t.layout.panes());
  const commandDoneListeners = [];

  function newPane(cwd, host) {
    return new KTPane.Pane({
      host,
      cwd,
      fontSize: settings.fontSize,
      look: look(),
      onChange: () => renderBar(),
      onFocus: (pane) => focusPane(pane),
      onFindResults,
      onLink: openLink,
      onLinkHover: showLinkTip,
      onLinkLeave: hideLinkTip,
      onCopyBlock: copyBlock,
      onKey: (e) => appShortcut(e),
      toast,
      onCommandDone: (pane, cmd, code, ms) => {
        const tab = tabOf(pane);
        if (tab) { tabs.mark(tab.id, code === 0); renderBar(); }
        for (const fn of commandDoneListeners) fn(cmd);
        tellIfOutOfSight(pane, cmd, code, ms);
      },
    });
  }

  /** Opens a tab after the current one, in the current pane's folder. */
  async function newTab(cwd = active()?.cwd || home || "/") {
    const el = document.createElement("div");
    el.className = "tabview";
    $("screen").append(el);
    const pane = newPane(cwd, el);
    const tab = tabs.add(new KTLayout.Layout(pane));
    tab.el = el;
    renderLayout(tab);
    showActive();
    flash("newTab");
    await pane.start();
  }

  function showActive() {
    const tab = tabs.active;
    if (findPane && findPane !== active()) closeFind(false);
    for (const t of tabs.tabs) t.el.hidden = t !== tab;
    if (!tab) return;
    for (const p of tab.layout.panes()) p.refit();
    active()?.focus();
    renderBar();
  }

  function activate(tab) {
    if (!tab) return;
    // Clicking the tab you are on leaves the strip alone, so a double-click
    // lands on the same element twice and opens rename.
    if (tab.id === tabs.activeId) { active()?.focus(); return; }
    tabs.activate(tab.id);
    showActive();
  }

  /**
   * Closes a tab and every pane in it, asking first when a program is running
   * in one of them. Closing the last tab closes the window.
   */
  async function closeTab(id = tabs.activeId) {
    const tab = tabs.find(id);
    if (!tab || !(await mayClose(tab.layout.panes(), "in this tab"))) return;
    dropTab(tab);
  }

  function dropTab(tab) {
    if (!tabs.remove(tab.id)) return; // already closed while asking
    if (tab.layout.has(findPane)) closeFind(false);
    for (const p of tab.layout.panes()) p.dispose();
    tab.el.remove();
    if (!tabs.length) {
      // Closing the last tab is a fresh start: nothing of this window reopens.
      saveNow().finally(() => appWindow.close().catch(() => {}));
      return;
    }
    showActive();
  }

  /** ⌘W: closes the focused pane, or its tab when it is the tab's last pane. */
  async function closePane() {
    const tab = tabs.active;
    const pane = active();
    if (!tab || !pane) return;
    if (tab.layout.size === 1) { closeTab(tab.id); return; }
    if (!(await mayClose([pane], "in this pane"))) return;
    if (!tab.layout.has(pane)) return; // closed while asking
    if (tab.layout.size === 1) { dropTab(tab); return; }
    if (pane === findPane) closeFind(false);
    tab.layout.remove(pane);
    pane.dispose();
    renderLayout(tab);
    active()?.focus();
    renderBar();
  }

  // ---------- split panes ----------
  const boxes = new WeakMap(); // split node -> its element

  /** Works out the smallest pane, 12 columns by 4 rows, as a share of the tab. */
  function measureMin(tab) {
    const pane = tab.layout.focused;
    const screen = pane?.el.querySelector(".xterm-screen");
    const { cols, rows } = pane?.term ?? {};
    const W = tab.el.clientWidth, H = tab.el.clientHeight;
    if (!screen || !cols || !rows || !W || !H) return;
    const padX = pane.el.clientWidth - pane.inner.clientWidth; // the terminal's inset
    const padY = pane.el.clientHeight - pane.inner.clientHeight;
    tab.layout.min = {
      w: (12 * (screen.clientWidth / cols) + padX) / W,
      h: (4 * (screen.clientHeight / rows) + padY) / H,
    };
  }

  /** Builds a tab's split boxes, dividers and panes from its layout. */
  function renderLayout(tab) {
    const { layout, el } = tab;
    const draw = (node) => {
      if (KTLayout.isLeaf(node)) return node.pane.el;
      const box = document.createElement("div");
      box.className = "split " + node.dir;
      boxes.set(node, box);
      node.children.forEach((child, i) => {
        if (i > 0) box.append(divider(tab, node, i - 1, box));
        box.append(draw(child));
      });
      return box;
    };
    // Moving a focused terminal doesn't blur it, and xterm would go on drawing
    // its cursor as focused. Blur it first; callers focus the right pane after.
    if (el.contains(document.activeElement)) document.activeElement.blur();
    const top = draw(layout.root);
    el.replaceChildren(top);
    top.style.flex = "1 1 0";
    sizeBoxes(layout.root);
    paintLayout(tab);
  }

  function sizeBoxes(node) {
    if (KTLayout.isLeaf(node)) return;
    node.children.forEach((child, i) => {
      const cel = KTLayout.isLeaf(child) ? child.pane.el : boxes.get(child);
      if (cel) cel.style.flex = `${node.sizes[i]} 1 0`;
      sizeBoxes(child);
    });
    saveSoon(); // a divider moved
  }

  /** Marks the focused pane, and the zoomed pane with the splits around it. */
  function paintLayout(tab) {
    const { layout, el } = tab;
    el.classList.toggle("multi", layout.size > 1);
    el.classList.toggle("zoomed", !!layout.zoomed);
    const path = new Set();
    for (let n = layout.zoomed && layout.leafOf(layout.zoomed); n; n = layout.parentOf(n)) path.add(n);
    const walk = (node) => {
      const nel = KTLayout.isLeaf(node) ? node.pane.el : boxes.get(node);
      nel?.classList.toggle("zoompath", path.has(node));
      if (KTLayout.isLeaf(node)) nel.classList.toggle("on", node.pane === layout.focused);
      else node.children.forEach(walk);
    };
    walk(layout.root);
  }

  /** A line between two panes. Drag it to share the room differently. */
  function divider(tab, node, i, box) {
    const d = document.createElement("div");
    d.className = "divider";
    d.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      measureMin(tab);
      d.setPointerCapture(e.pointerId);
      d.classList.add("drag");
      const move = (ev) => {
        const r = box.getBoundingClientRect();
        const at = node.dir === "row" ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
        if (tab.layout.setDivider(node, i, at)) sizeBoxes(node);
      };
      const done = () => {
        d.classList.remove("drag");
        d.removeEventListener("pointermove", move);
        d.removeEventListener("pointerup", done);
        d.removeEventListener("pointercancel", done);
        active()?.focus();
      };
      d.addEventListener("pointermove", move);
      d.addEventListener("pointerup", done);
      d.addEventListener("pointercancel", done);
    });
    return d;
  }

  /** Splits the focused pane: the new one opens to its right or below it, in its folder. */
  async function split(side) {
    const tab = tabs.active;
    const pane = active();
    if (!tab || !pane) return;
    flash("split");
    measureMin(tab);
    if (!tab.layout.canSplit(pane, side)) { toast("There isn't room to split this pane."); return; }
    closeFind(false); // the new pane takes the focus
    const fresh = newPane(pane.cwd || home || "/", tab.el);
    tab.layout.split(pane, side, fresh);
    renderLayout(tab);
    fresh.focus();
    renderBar();
    await fresh.start();
  }

  /** A pane took the focus (a click, or a key that moved it). */
  function focusPane(pane) {
    const tab = tabOf(pane);
    if (!tab || tab !== tabs.active) return;
    // Before the early return: a split has already moved the layout's focus here.
    if (findPane && findPane !== pane) closeFind(false);
    if (tab.layout.focused === pane) return;
    tab.layout.focus(pane);
    paintLayout(tab);
    renderBar();
  }

  /** Moves the focus to another pane, and the keyboard with it. */
  function goToPane(pane) {
    const tab = tabs.active;
    if (!tab || !pane) return;
    if (findPane && findPane !== pane) closeFind(false);
    tab.layout.focus(pane);
    paintLayout(tab);
    pane.focus();
    renderBar();
  }

  function resizePane(side) {
    const tab = tabs.active;
    if (!tab) return;
    measureMin(tab);
    if (tab.layout.resize(active(), side)) sizeBoxes(tab.layout.root);
  }

  function zoomPane() {
    const tab = tabs.active;
    if (!tab || tab.layout.size < 2) return;
    tab.layout.toggleZoom();
    paintLayout(tab);
    active()?.focus();
    renderBar();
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
    saveSoon(); // tabs, names and folders all change through here
    const tab = tabs.active;
    const pane = tab?.layout.focused;
    const multi = tabs.length > 1;
    $("top").classList.toggle("multi", multi);
    $("where").hidden = multi;
    $("tabs").hidden = !multi;
    if (pane) {
      $("cwd").textContent = short(pane.cwd);
      $("branch").hidden = !pane.branch;
      $("branch").textContent = pane.branch || "";
      $("zoomMark").hidden = !tab.layout.zoomed;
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
      el.title = short(tab.layout.focused.cwd);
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
      const focused = tab.layout.focused;
      if (on && focused.branch) {
        const br = document.createElement("span");
        br.className = "tbranch";
        br.textContent = focused.branch;
        el.append(br);
      }
      if (tab.layout.zoomed) {
        const z = document.createElement("span");
        z.className = "zoommark";
        z.title = "A pane fills the tab";
        z.textContent = "⤢";
        el.append(z);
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

  // ---------- find in scrollback ----------
  // One find bar per window. It sits at the top right of the pane it searches,
  // and closes when the focus moves to another pane.
  const findBar = $("find"), findIn = $("findIn"), findCount = $("findCount");
  const findOpts = { caseSensitive: false, regex: false };
  let findPane = null;

  function openFind() {
    const pane = active();
    if (!pane) return;
    if (findPane && findPane !== pane) closeFind(false);
    findPane = pane;
    pane.el.append(findBar);
    findBar.hidden = false;
    const picked = pane.selection();
    if (picked && !picked.includes("\n")) findIn.value = picked;
    findIn.focus();
    findIn.select();
    if (findIn.value) runFind({ incremental: true });
  }

  function closeFind(refocus = true) {
    const pane = findPane;
    if (!pane) return;
    findPane = null;
    pane.clearFind();
    findBar.hidden = true;
    document.body.append(findBar); // out of the pane, which may be about to go
    showCount("");
    if (refocus) pane.focus();
  }

  /** ⌘G and ⌘⇧G: the next or previous match, or open the bar when it is closed. */
  function findAgain(back) {
    if (findPane && findIn.value) runFind({ back });
    else openFind();
  }

  function runFind({ back = false, incremental = false } = {}) {
    if (!findPane) return;
    const query = findIn.value;
    if (!query) { findPane.clearFind(); showCount(""); return; }
    try {
      if (!findPane.find(query, { ...findOpts, back, incremental })) showCount("No matches");
    } catch {
      findPane.clearFind();
      showCount("Bad pattern", "bad");
    }
  }

  function showCount(text, kind = "") {
    findCount.textContent = text;
    findCount.className = "findcount " + kind;
  }

  function onFindResults(pane, { resultIndex, resultCount }) {
    if (pane !== findPane || !findIn.value) return;
    if (!resultCount) showCount("No matches");
    else if (resultIndex >= 0) showCount(`${resultIndex + 1} of ${resultCount}`);
    else showCount(`${resultCount} matches`);
  }

  findIn.addEventListener("input", () => runFind({ incremental: true }));
  findIn.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); runFind({ back: e.shiftKey }); }
  });
  // Esc closes the bar from any of its controls, not only the input.
  findBar.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeFind(); }
  });
  for (const [id, key] of [["findCase", "caseSensitive"], ["findRegex", "regex"]]) {
    const b = $(id);
    b.addEventListener("click", () => {
      findOpts[key] = !findOpts[key];
      b.setAttribute("aria-pressed", String(findOpts[key]));
      runFind({ incremental: true });
    });
  }
  $("findPrevBtn").addEventListener("click", () => runFind({ back: true }));
  $("findNextBtn").addEventListener("click", () => runFind());
  $("findClose").addEventListener("click", () => closeFind());
  // The buttons leave the focus in the input, so typing carries on.
  findBar.addEventListener("mousedown", (e) => { if (e.target !== findIn) e.preventDefault(); });

  // ---------- links ----------
  // ⌘-click (Ctrl-click on Linux) opens a link; a plain click never does, so
  // selecting text stays safe. Rust decides what may be opened.
  const linkKey = isMac ? "⌘" : "Ctrl";
  const linkTip = $("linktip");
  let tipTimer = 0;

  function openLink(e, target, pane) {
    if (!(isMac ? e.metaKey : e.ctrlKey)) return;
    hideLinkTip();
    invoke("open_link", { target, cwd: pane.cwd || null }).catch((err) =>
      toast(String(err) === "not_found" ? "Kerstel Terminal opens only web links and files that exist." : `Could not open it: ${err}`, "bad"));
  }

  /** After a moment, says how to open the link, and shows its target when the text hides it. */
  function showLinkTip(e, target, shown) {
    clearTimeout(tipTimer);
    const x = e.clientX, y = e.clientY;
    tipTimer = setTimeout(() => {
      const hidden = shown.trim() !== target.trim();
      linkTip.replaceChildren();
      if (hidden) {
        const t = document.createElement("div");
        t.className = "linktarget";
        t.textContent = target;
        linkTip.append(t);
      }
      const how = document.createElement("div");
      how.textContent = `${linkKey}-click to open`;
      linkTip.append(how);
      linkTip.hidden = false;
      const r = linkTip.getBoundingClientRect();
      linkTip.style.left = Math.max(8, Math.min(x + 12, innerWidth - r.width - 8)) + "px";
      linkTip.style.top = (y + 18 + r.height > innerHeight ? y - r.height - 8 : y + 18) + "px";
    }, 450);
  }

  function hideLinkTip() {
    clearTimeout(tipTimer);
    linkTip.hidden = true;
  }

  // ---------- commands as blocks ----------
  /** Copies a finished command's output. It may hold secrets, so it happens only when asked. */
  async function copyBlock(pane, block) {
    if (!pane || !block) { toast("No command has finished here yet."); return; }
    const lines = pane.output(block);
    if (!lines.length) { toast("That command printed nothing."); return; }
    try {
      await invoke("clipboard_write", { text: lines.join("\n") });
      toast(`Copied ${lines.length} line${lines.length === 1 ? "" : "s"} of output.`);
    } catch (e) {
      toast(`Could not copy: ${e}`, "bad");
    }
  }

  function selectOutput() {
    const pane = active();
    if (!pane) return;
    if (pane.fullScreen) toast("Leave the full-screen program first.");
    else if (!pane.selectOutput(pane.blockInView())) toast("No command output to select here.");
  }

  // ---------- window actions ----------
  const modLabel = isMac ? "⌘" : "Ctrl⇧";
  document.querySelectorAll("kbd[data-mod]").forEach((k) => (k.textContent = modLabel + k.textContent));
  const hints = $("hints");

  /** Makes this window match `next`, whichever window changed it. */
  function applySettings(next) {
    const old = settings;
    settings = { ...settings, ...next };
    const theme = themeName();
    const themeChanged = theme !== shownTheme;
    shownTheme = theme;
    document.documentElement.dataset.theme = theme;
    if (old.appearance !== settings.appearance) {
      appWindow.setTheme(settings.appearance === "system" ? null : settings.appearance).catch(() => {});
    }
    const panes = everyPane();
    if (old.fontSize !== settings.fontSize) for (const p of panes) p.setFontSize(settings.fontSize);
    if (themeChanged || old.fontFamily !== settings.fontFamily || old.optionAsMeta !== settings.optionAsMeta) {
      const l = look();
      for (const p of panes) p.setLook(l);
    }
    if (hints.classList.contains("off") === settings.hints) {
      hints.classList.toggle("off", !settings.hints);
      for (const p of tabs.active?.layout.panes() ?? []) p.refit();
    }
    if (old.reopen !== settings.reopen) {
      if (settings.reopen) saveNow();
      else invoke("session_save", { tabs: null }).catch(() => {}); // forget this window's tabs
    }
    if (!sheet.hidden) renderSettings();
  }
  // Answers and events can cross: keep only what is newer than what this window has.
  let settingsRevision = -1;
  let quickAvailable = true; // false where global shortcuts can't work (Wayland)
  function takeSettings(update) {
    if (!update || update.revision < settingsRevision) return;
    settingsRevision = update.revision;
    quickAvailable = update.quick !== false;
    applySettings(update.settings);
  }
  /** Changes settings in every window. */
  function changeSettings(changes) {
    return invoke("settings_set", { changes }).then(takeSettings, (e) => toast(String(e), "bad"));
  }
  // Appearance "System" follows the system as it switches between light and dark.
  systemDark.addEventListener("change", () => applySettings({}));

  function flash(name) {
    const el = hints.querySelector(`[data-hint="${name}"]`);
    if (!el) return;
    el.classList.add("down");
    setTimeout(() => el.classList.remove("down"), 180);
  }
  function zoom(delta) {
    const { SIZE_DEFAULT, SIZE_MIN, SIZE_MAX } = KTSettings;
    const fontSize = delta === 0 ? SIZE_DEFAULT : Math.min(SIZE_MAX, Math.max(SIZE_MIN, settings.fontSize + delta));
    changeSettings({ fontSize });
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
    changeSettings({ hints: !settings.hints });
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
    close: closePane,
    splitRight: () => split("right"),
    splitDown: () => split("down"),
    nextPane: () => goToPane(tabs.active?.layout.step(1)),
    prevPane: () => goToPane(tabs.active?.layout.step(-1)),
    zoomPane,
    find: openFind,
    prevCommand: () => active()?.jumpToPrompt(-1),
    nextCommand: () => active()?.jumpToPrompt(1),
    selectOutput,
    copyOutput: () => copyBlock(active(), active()?.lastBlock()),
    findNext: () => findAgain(false),
    findPrev: () => findAgain(true),
    nextTab: () => activate(tabs.step(1)),
    prevTab: () => activate(tabs.step(-1)),
    renameTab: () => tabs.active && openRename(tabs.active),
    moveTabLeft: () => moveTab(-1),
    moveTabRight: () => moveTab(1),
    quit, // macOS: Quit in the app's menu
    showFinished: () => finished?.(),
    settings: openSettings,
    checkUpdates: checkForUpdates, // also in the app's menu on macOS
    installUpdate: restartToUpdate,
  };
  for (let n = 1; n <= 9; n++) ACTIONS["tab" + n] = () => activate(tabs.go(n));
  for (const side of ["left", "right", "up", "down"]) {
    const Side = side[0].toUpperCase() + side.slice(1);
    ACTIONS["focus" + Side] = () => { const p = active(); if (p) goToPane(tabs.active.layout.neighbor(p, side)); };
    ACTIONS["resize" + Side] = () => resizePane(side);
  }

  // How each action's keys read, for the palette and tooltips.
  const CHORDS = isMac
    ? { settings: "⌘,", palette: "⌘K", kerstel: "⌘J", clear: "⌘L", zoomIn: "⌘+", zoomOut: "⌘−", zoomReset: "⌘0", hints: "⌘/",
        newTab: "⌘T", newWindow: "⌘N", close: "⌘W", nextTab: "⌘⇧]", prevTab: "⌘⇧[",
        find: "⌘F", findNext: "⌘G", findPrev: "⌘⇧G", prevCommand: "⌘↑", nextCommand: "⌘↓", selectOutput: "⌘⇧A",
        splitRight: "⌘D", splitDown: "⌘⇧D", nextPane: "⌘]", prevPane: "⌘[", zoomPane: "⌘⇧↩",
        focusLeft: "⌘⌥←", focusRight: "⌘⌥→", focusUp: "⌘⌥↑", focusDown: "⌘⌥↓" }
    : { settings: "Ctrl⇧,", palette: "Ctrl⇧K", kerstel: "Ctrl⇧J", clear: "Ctrl⇧L", zoomIn: "Ctrl⇧+", zoomOut: "Ctrl⇧−", zoomReset: "Ctrl⇧0", hints: "Ctrl⇧/",
        newTab: "Ctrl⇧T", newWindow: "Ctrl⇧N", close: "Ctrl⇧W", nextTab: "Ctrl PgDn", prevTab: "Ctrl PgUp",
        find: "Ctrl⇧F", prevCommand: "Ctrl⇧↑", nextCommand: "Ctrl⇧↓", selectOutput: "Ctrl⇧A",
        splitRight: "Ctrl⇧O", splitDown: "Ctrl⇧E", nextPane: "Ctrl⇧]", prevPane: "Ctrl⇧[", zoomPane: "Ctrl⇧↩",
        focusLeft: "Ctrl⌥←", focusRight: "Ctrl⌥→", focusUp: "Ctrl⌥↑", focusDown: "Ctrl⌥↓" };
  document.querySelectorAll("kbd[data-chord]").forEach((k) => (k.textContent = CHORDS[k.dataset.chord]));
  const tabChord = (i, last) => (i < 8 ? `${modLabel}${i + 1}` : last ? `${modLabel}9` : "");

  // A shortcut can arrive twice on macOS, as a key and from the app's menu.
  let lastRun = { action: "", source: "", at: 0 };
  function run(action, source) {
    if (answer) return; // the question before closing waits for its answer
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
    // Panes: ⌘⌥ arrows move the focus and ⌘⌃ arrows resize (Ctrl+Alt and Ctrl+Shift+Alt on Linux).
    const ARROWS = { ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down" };
    if (ARROWS[k]) {
      const { metaKey: cmd, ctrlKey: ctrl, altKey: alt, shiftKey: shift } = e;
      if (isMac ? cmd && alt && !ctrl && !shift : ctrl && alt && !shift && !cmd) return "focus" + ARROWS[k];
      if (isMac ? cmd && ctrl && !alt && !shift : ctrl && alt && shift && !cmd) return "resize" + ARROWS[k];
    }
    const mod = isMac ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey;
    if (!mod) return null;
    const shifted = isMac && e.shiftKey; // on Linux, Shift is part of the modifier
    if (k === "Enter" && (shifted || !isMac)) return "zoomPane";
    if (!shifted && /^Digit[1-9]$/.test(c)) return "tab" + c.slice(5);
    if (!shifted && c === "BracketRight") return "nextPane";
    if (!shifted && c === "BracketLeft") return "prevPane";
    if (!shifted && k === "ArrowUp") return "prevCommand";
    if (!shifted && k === "ArrowDown") return "nextCommand";
    if (!shifted && c === "Comma") return "settings"; // by position: Shift turns it into < on Linux
    if (shifted) {
      if (k === "d") return "splitDown";
      if (k === "g") return "findPrev";
      if (k === "a") return "selectOutput";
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
      case "f": return "find";
      case "a": return isMac ? null : "selectOutput";
      case "g": return isMac ? "findNext" : null;
      case "d": return isMac ? "splitRight" : null;
      case "o": return isMac ? null : "splitRight";
      case "e": return isMac ? null : "splitDown";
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
    if (!action) return false;
    if (e.type === "keydown") run(action, "key");
    e.preventDefault();
    return true;
  }

  // Keys typed outside a terminal (the tab strip, the Kerstel panel) still switch
  // and open tabs. Clearing, copying and pasting stay with the focused field.
  const ANYWHERE = new Set(["settings", "palette", "kerstel", "zoomIn", "zoomOut", "zoomReset", "hints", "newTab", "newWindow", "close", "nextTab", "prevTab",
    "splitRight", "splitDown", "nextPane", "prevPane", "zoomPane", "find", "findNext", "findPrev",
    "tab1", "tab2", "tab3", "tab4", "tab5", "tab6", "tab7", "tab8", "tab9"]);
  document.addEventListener("keydown", (e) => {
    if (e.target.closest?.(".xterm") || e.target === palIn || e.target.closest?.("#settings")) return;
    const action = actionFor(e);
    if (!action || !ANYWHERE.has(action)) return;
    e.preventDefault();
    run(action, "key");
  });

  // macOS: the app's menus send their items here.
  window.__TAURI__.webviewWindow?.getCurrentWebviewWindow().listen("menu", (e) => run(String(e.payload), "menu")).catch(() => {});

  // ---------- command palette ----------
  const pal = $("pal"), palIn = $("palIn"), palList = $("palList"), palEnter = $("palEnter");
  const PALETTE_ACTIONS = [
    ["New tab", "newTab"], ["New window", "newWindow"], ["Close", "close"], ["Next tab", "nextTab"], ["Previous tab", "prevTab"],
    ["Find…", "find"],
    ["Copy last command's output", "copyOutput"], ["Select command output", "selectOutput"],
    ["Previous command", "prevCommand"], ["Next command", "nextCommand"],
    ["Split right", "splitRight"], ["Split down", "splitDown"],
    ["Next pane", "nextPane", null, true], ["Previous pane", "prevPane", null, true], ["Zoom pane", "zoomPane", null, true],
    ["Rename tab…", "renameTab"], ["Move tab left", "moveTabLeft"], ["Move tab right", "moveTabRight"],
    ["Kerstel panel", "kerstel"], ["Kerstel: add a secret", null, () => window.KT.addSecret?.()],
    ["Clear screen", "clear"], ["Bigger text", "zoomIn"], ["Smaller text", "zoomOut"], ["Reset text size", "zoomReset"],
    ["Show or hide key hints", "hints"], ["Settings…", "settings"],
    ["Check for updates…", "checkUpdates"],
    ["Restart to update", "installUpdate", null, false, () => update?.way === "inPlace"], // also finishes an installed one
    ["Download the new version", "installUpdate", null, false, () => update != null && update.way !== "inPlace"],
    ["Show the command that finished", "showFinished", null, false, () => finished != null],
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
        .filter(({ label, t }) => match(label + " " + t.layout.focused.cwd))
        .map(({ t, i, label }) => ({
          label: (t.id === tabs.activeId ? "● " : "") + label,
          code: tabChord(i, i === tabs.length - 1),
          run: () => activate(t),
        }));
      if (list.length) groups.push(["Tabs", list]);
    }
    const common = COMMON.filter(([l, c]) => match(l + " " + c)).map(([l, c]) => ({ label: l, code: c, insert: c }));
    if (common.length) groups.push(["Commands", common]);
    const panes = tabs.active?.layout.size ?? 0;
    const closes = panes > 1 ? "Close pane" : "Close tab";
    const acts = PALETTE_ACTIONS
      .filter(([, , , needsPanes, when]) => (!needsPanes || panes > 1) && (!when || when()))
      .map(([label, action, fn]) => [action === "close" ? closes : action === "zoomPane" && tabs.active?.layout.zoomed ? "Unzoom pane" : label, action, fn])
      .filter(([l]) => match(l))
      .map(([label, action, fn]) => ({ label, code: CHORDS[action] || "", run: fn || (() => run(action, "palette")) }));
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
    palEnter.textContent = "insert";
    palIn.placeholder = "Search commands…";
    pal.hidden = false; palIn.value = ""; sel = 0;
    renderPalette(); palIn.focus();
  }
  function openRename(tab) {
    renaming = tab;
    palEnter.textContent = "rename";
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

  // ---------- settings sheet ----------
  // A short list of rows in the style of the palette. ↑ and ↓ move between rows,
  // ← and → change the one you're on, and the font row takes typing. A change
  // applies at once, in every window.
  const sheet = $("settings"), setBox = $("setBox"), setRows = $("setRows");
  const ROWS = KTSettings.rowsFor(isMac);
  let setSel = 0;
  let recording = false; // the quick terminal row is waiting for keys

  function openSettings() {
    if (!pal.hidden) closePalette();
    sheet.hidden = false;
    setSel = 0;
    recording = false;
    renderSettings();
  }
  function closeSettings() {
    if (sheet.hidden) return;
    recording = false;
    const font = setRows.querySelector("input");
    if (font && font.value.trim() !== settings.fontFamily) changeSettings({ fontFamily: font.value });
    sheet.hidden = true;
    active()?.focus();
  }
  function renderSettings() {
    const typing = document.activeElement?.closest?.(".setrow input");
    const draft = typing ? typing.value : null; // keep what is being typed when another window changes something
    setRows.replaceChildren(...ROWS.map((row, i) => {
      const el = document.createElement("div");
      el.className = "setrow" + (i === setSel ? " on" : "");
      el.onmousedown = () => { setSel = i; markSetting(); };
      const text = document.createElement("div");
      text.className = "setlabel";
      const label = document.createElement("span");
      label.textContent = row.label;
      text.append(label);
      if (row.note) {
        const note = document.createElement("small");
        note.textContent = row.kind === "shortcut" && !quickAvailable
          ? "Global shortcuts don't work on Wayland, so the quick terminal is off."
          : isMac ? row.note : row.note.replace("⌘+ and ⌘−, and ⌘0", "Ctrl+Shift+= and Ctrl+Shift+−, and Ctrl+Shift+0");
        text.append(note);
      }
      el.append(text, settingControl(row, draft));
      return el;
    }));
    markSetting();
  }
  function settingControl(row, draft) {
    const value = settings[row.key];
    const button = (label, onclick, on) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.tabIndex = -1;
      if (on != null) { b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(on)); }
      b.onclick = onclick;
      return b;
    };
    const box = document.createElement("div");
    if (row.kind === "shortcut") {
      const b = button(recording ? "Press the keys…" : KTShortcut.label(value, isMac), () => {
        if (quickAvailable) { recording = !recording; renderSettings(); }
      });
      b.disabled = !quickAvailable;
      b.setAttribute("aria-pressed", String(recording));
      box.className = "setseg setkeys" + (recording ? " recording" : "");
      box.append(b);
      return box;
    }
    if (row.kind === "font") {
      const input = document.createElement("input");
      input.value = draft ?? value;
      input.placeholder = "JetBrains Mono";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.setAttribute("aria-label", row.label);
      input.addEventListener("change", () => changeSettings({ fontFamily: input.value }));
      box.className = "setfont";
      box.append(input);
    } else if (row.kind === "size") {
      const shown = document.createElement("span");
      shown.className = "setsize";
      shown.textContent = String(value);
      box.className = "setseg";
      box.append(button("−", () => changeSettings({ fontSize: KTSettings.step(row, value, -1) })), shown,
        button("+", () => changeSettings({ fontSize: KTSettings.step(row, value, 1) })));
    } else {
      box.className = "setseg";
      box.setAttribute("role", "radiogroup");
      box.setAttribute("aria-label", row.label);
      box.append(...row.options.map(([v, label]) => button(label, () => changeSettings({ [row.key]: v }), v === value)));
    }
    return box;
  }
  /** Highlights the row you're on, and puts the focus in it: the font field, or the sheet. */
  function markSetting() {
    setRows.querySelectorAll(".setrow").forEach((r, i) => r.classList.toggle("on", i === setSel));
    const row = setRows.children[setSel];
    row?.scrollIntoView({ block: "nearest" });
    const input = row?.querySelector("input");
    if (input) { if (document.activeElement !== input) input.focus(); }
    else setBox.focus();
  }
  sheet.addEventListener("keydown", (e) => {
    e.stopPropagation(); // the sheet's keys never reach the shell or the app's shortcuts
    const row = ROWS[setSel];
    const inInput = e.target.tagName === "INPUT";
    if (recording) { // every key belongs to the shortcut being recorded
      e.preventDefault();
      const stop = () => { recording = false; renderSettings(); };
      if (e.key === "Escape") stop();
      else if (e.key === "Backspace" || e.key === "Delete") changeSettings({ quickShortcut: "" }).finally(stop);
      else {
        const shortcut = KTShortcut.fromEvent(e);
        if (shortcut) changeSettings({ quickShortcut: shortcut }).finally(stop);
      }
      return;
    }
    if (row.kind === "shortcut" && quickAvailable && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); recording = true; renderSettings(); }
    else if (row.kind === "shortcut" && (e.key === "Backspace" || e.key === "Delete")) { e.preventDefault(); changeSettings({ quickShortcut: "" }); }
    else if (e.key === "Escape" || actionFor(e) === "settings") { e.preventDefault(); closeSettings(); }
    else if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) { e.preventDefault(); setSel = (setSel + 1) % ROWS.length; markSetting(); }
    else if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) { e.preventDefault(); setSel = (setSel - 1 + ROWS.length) % ROWS.length; markSetting(); }
    else if (inInput && e.key === "Enter") { e.preventDefault(); e.target.blur(); setBox.focus(); } // its change event saves it
    else if (!inInput && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const next = KTSettings.step(row, settings[row.key], e.key === "ArrowRight" ? 1 : -1);
      if (next !== settings[row.key]) changeSettings({ [row.key]: next });
    }
  });
  sheet.addEventListener("mousedown", (e) => { if (e.target === sheet) { e.preventDefault(); closeSettings(); } });

  // ---------- asking before closing a running program ----------
  const ask = $("ask"), askText = $("askText"), askOk = $("askOk"), askCancel = $("askCancel");
  let answer = null; // answers the question on screen

  /**
   * Resolves true when `panes` may close: at once when no program other than
   * the shell runs in them, otherwise when the user chooses to. With `panes`
   * null, asks about every window, to quit. `quitting` is true to quit, or the
   * words to ask with for another way of ending every shell (KTAsk.question).
   */
  async function mayClose(panes, where, quitting = false) {
    if (answer) return false; // one question at a time
    const ids = panes?.map((p) => p.session).filter((id) => id != null);
    if (ids && !ids.length) return true;
    let names;
    try { names = await invoke("pty_running", ids ? { ids } : {}); } catch { return true; }
    if (!names.length) return true;
    if (answer) return false;
    return new Promise((resolve) => {
      const back = document.activeElement;
      answer = (ok) => {
        answer = null;
        ask.hidden = true;
        // Closing moves the focus on; staying gives it back.
        if (!ok) (back?.isConnected && back !== document.body ? back : active())?.focus();
        resolve(ok);
      };
      askText.replaceChildren(...KTAsk.question(names, where, quitting).map((p) => {
        if (!p.bold) return p.text;
        const b = document.createElement("b");
        b.textContent = p.text; // a program's name is never read as HTML
        return b;
      }));
      askOk.textContent = typeof quitting === "string" ? "Restart" : quitting ? "Quit" : "Close";
      ask.hidden = false;
      askCancel.focus(); // so Enter cancels
    });
  }
  askCancel.addEventListener("click", () => answer?.(false));
  askOk.addEventListener("click", () => answer?.(true));
  ask.addEventListener("mousedown", (e) => { if (e.target === ask) { e.preventDefault(); answer?.(false); } });
  ask.addEventListener("keydown", (e) => {
    e.stopPropagation(); // no shortcuts while asking
    if (e.key === "Escape") { e.preventDefault(); answer?.(false); }
    else if (e.key === "Enter") { e.preventDefault(); answer?.(e.target === askOk); } // Enter cancels, unless you moved to Close
    else if (e.key === "Tab") { e.preventDefault(); (document.activeElement === askOk ? askCancel : askOk).focus(); }
  });

  /** macOS ⌘Q: quits, asking first when a program runs in any window. */
  async function quit() {
    if (!(await mayClose(null, "in Kerstel Terminal", true))) return;
    await saveNow();
    invoke("quit_app").catch(() => {});
  }

  // The window's close button, and closing its last tab. A window with no tabs
  // left has nothing to ask about.
  appWindow.onCloseRequested(async (e) => {
    if (!(await mayClose(everyPane(), "in this window"))) e.preventDefault();
    else await saveNow(); // kept if it is the last window, so it reopens
  }).catch(() => {});

  // ---------- updates ----------
  // Rust looks for a new version (update.rs) and sends every window an `update`
  // event: the version, or null to hide the notice. Nothing downloads or
  // installs until you choose Restart to update, and the notice never takes the
  // focus from the terminal. Once the update is installed, it asks about running
  // programs right before restarting, so one started during the download is
  // asked about too. A copy that can't replace itself, such as a .deb, offers
  // the download page instead. The quick terminal shows no card, but its
  // palette offers the same actions.
  const upCard = $("update"), upText = $("updateText"), upLater = $("updateLater"), upGo = $("updateGo");
  let update = null, busy = false; // busy: this window is installing or asking

  function showUpdate(found) {
    update = found ?? null;
    upCard.hidden = quick || !update;
    if (!update) return;
    const inPlace = update.way === "inPlace";
    upText.textContent = update.installed
      ? `Kerstel Terminal ${update.version} is installed`
      : `Kerstel Terminal ${update.version} is ${inPlace ? "ready" : "out"}`;
    upGo.textContent = update.installed ? "Restart" : inPlace ? "Restart to update" : "Download";
    upGo.title = inPlace ? `Restart and update from ${update.current}` : update.page;
    upGo.disabled = upLater.disabled = busy;
  }
  async function restartToUpdate() {
    const chosen = update; // Later in another window may hide it meanwhile
    if (!chosen || busy) return;
    if (chosen.way !== "inPlace") {
      invoke("open_link", { target: chosen.page, cwd: null }).catch((e) => toast(`Could not open it: ${e}`, "bad"));
      return;
    }
    busy = true;
    try {
      if (!chosen.installed) {
        upText.textContent = `Updating to ${chosen.version}…`;
        upGo.disabled = upLater.disabled = true;
        await invoke("update_install"); // every window's card hears how it ended
      }
      busy = false; // the card may offer Restart while the question is open
      showUpdate(update);
      if (!(await mayClose(null, "in Kerstel Terminal", "Restart to update"))) return;
      busy = true;
      await saveNow();
      await invoke("update_restart"); // restarts the app
    } catch (e) {
      toast(String(e), "bad");
    } finally {
      busy = false;
      showUpdate(update);
    }
  }
  async function checkForUpdates() {
    toast("Checking for updates…");
    try {
      const found = await invoke("update_check"); // also sends the `update` event
      showUpdate(found);
      if (!found) toast("Kerstel Terminal is up to date.", "ok");
      else if (quick) toast(`Kerstel Terminal ${found.version} is ${found.way === "inPlace" ? "ready: choose Restart to update in the palette" : "out: choose Download the new version in the palette"}.`, "ok");
      else $("toast").hidden = true;
    } catch (e) {
      toast(`Couldn't check for updates: ${e}`, "bad");
    }
  }
  for (const b of [upLater, upGo]) b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the terminal's focus
  upLater.addEventListener("click", () => { invoke("update_later").catch(() => {}); active()?.focus(); });
  upGo.addEventListener("click", () => { restartToUpdate(); });
  {
    const webview = window.__TAURI__.webviewWindow?.getCurrentWebviewWindow();
    webview?.listen("update", (e) => showUpdate(e.payload)).catch(() => {});
    webview?.listen("update-progress", (e) => {
      if (update && !upCard.hidden && !update.installed) {
        upText.textContent = `Updating to ${update.version}… ${e.payload}%`;
        upGo.disabled = upLater.disabled = true;
      }
    }).catch(() => {});
    invoke("update_get").then(showUpdate, () => {}); // found before this window opened
  }

  // ---------- reopening windows and tabs ----------
  // A second after each change, this window's tabs go to Rust, which keeps them
  // with where the window is in session.json. Only folders, splits and names:
  // never scrollback, output or commands.
  const reopenOn = () => settings.reopen;
  let saveTimer = 0, saving = false; // saving: off until this window has its first tabs
  function saveSoon() {
    if (!saving) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 1000);
  }
  async function saveNow() {
    clearTimeout(saveTimer);
    if (!saving || !reopenOn()) return;
    await invoke("session_save", { tabs: KTSession.snapshot(tabs.tabs, tabs.activeId) }).catch(() => {});
  }

  /** Opens saved tabs, each pane in its folder with a fresh shell. False when there were none. */
  async function reopenTabs(saved) {
    const parsed = KTSession.parse(saved);
    if (!parsed) return false;
    const made = [];
    for (const t of parsed.tabs) {
      const el = document.createElement("div");
      el.className = "tabview";
      $("screen").append(el);
      const panes = [];
      const root = KTSession.build(t.tree, (cwd) => {
        const pane = newPane(cwd || home || "/", el);
        panes.push(pane);
        return pane;
      });
      const layout = new KTLayout.Layout(panes[0]);
      layout.root = root;
      layout.focused = layout.panes()[t.focus] ?? panes[0];
      const tab = tabs.add(layout);
      tab.el = el;
      if (t.name) tabs.rename(tab.id, t.name);
      made.push(...panes);
    }
    tabs.activate(tabs.tabs[parsed.active].id);
    for (const tab of tabs.tabs) renderLayout(tab);
    showActive();
    await Promise.all(made.map((p) => p.start()));
    return true;
  }

  // ---------- telling you when a long command finishes ----------
  // A command that ran at least `notifyAfter` seconds (10 by default, 0 for
  // never) and finished in a pane you can't see: Rust shows a system
  // notification when the app is behind other apps, and otherwise has the window
  // you're in show a message. Either one, clicked, brings back the pane.
  const notifyAfter = () => settings.notifyAfter;
  // Each pane keeps one tag for as long as it lives, so a notification still
  // finds its pane however many came after it.
  const tagOf = new WeakMap(); // pane -> tag
  const paneOf = new Map(); // tag -> the pane, held weakly
  let nextTag = 1;
  function tagFor(pane) {
    if (!tagOf.has(pane)) {
      for (const [t, ref] of paneOf) if (!ref.deref()) paneOf.delete(t); // forget closed panes
      tagOf.set(pane, nextTag);
      paneOf.set(nextTag, new WeakRef(pane));
      nextTag++;
    }
    return tagOf.get(pane);
  }

  /** True when `pane` is on screen: its tab in view, not hidden by another pane's zoom. */
  function inView(pane) {
    const tab = tabOf(pane);
    return tab === tabs.active && (!tab.layout.zoomed || tab.layout.zoomed === pane);
  }

  async function tellIfOutOfSight(pane, cmd, code, ms) {
    if (!KTNotify.long(ms, notifyAfter()) || !tabOf(pane)) return;
    if (inView(pane) && (await appWindow.isFocused().catch(() => true))) return; // you saw it finish
    const { title, body } = KTNotify.message(cmd, code, ms, short(pane.cwd));
    invoke("notify", { title, body, tag: tagFor(pane) }).catch(() => {});
  }

  /** Shows the pane a notification was about, if it is still open. */
  function showPane(tag) {
    const pane = paneOf.get(tag)?.deref();
    const tab = pane && tabOf(pane);
    if (!tab) { active()?.focus(); return; }
    activate(tab);
    goToPane(pane);
  }

  let finished = null; // shows the pane of the last message about a finished command

  // ---------- dropping files ----------
  // Files dropped on a pane type their paths at its prompt, quoted for the
  // shell; nothing runs until Enter. A tab dragged along the bar carries no
  // paths, so it never lights a pane.
  let dropOn = null; // the pane lit while files are dragged over it
  function paneAt(position) {
    // By each pane's own box, not what is drawn on top: the palette's backdrop
    // covers every pane while it is open.
    const ratio = window.devicePixelRatio || 1;
    const x = position.x / ratio, y = position.y / ratio;
    return tabs.active?.layout.panes().find((p) => {
      if (!p.visible) return false;
      const r = p.el.getBoundingClientRect();
      return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    }) ?? null;
  }
  function lightDrop(pane) {
    if (dropOn === pane) return;
    dropOn?.el.classList.remove("dropping");
    dropOn = pane;
    pane?.el.classList.add("dropping");
  }
  let dragging = false; // files, not a tab, are being dragged
  window.__TAURI__.webview?.getCurrentWebview().onDragDropEvent(({ payload: e }) => {
    if (e.type === "enter") dragging = e.paths.length > 0;
    if (!dragging) return;
    if (e.type === "enter" || e.type === "over") { lightDrop(paneAt(e.position) ?? active()); return; }
    lightDrop(null);
    dragging = false;
    if (e.type !== "drop" || answer) return;
    const pane = paneAt(e.position) ?? active();
    if (!pane) return;
    const { text, skipped } = KTDrop.typed(e.paths);
    if (!pal.hidden) closePalette(); // or its next Enter would go to the shell
    closeSettings();
    if (pane !== active()) goToPane(pane);
    if (text) pane.paste(text);
    pane.focus();
    if (skipped) toast(skipped === 1 ? "Left out a file whose name has control characters." : `Left out ${skipped} files whose names have control characters.`);
  }).catch(() => {});

  {
    const webview = window.__TAURI__.webviewWindow?.getCurrentWebviewWindow();
    webview?.listen("show-pane", (e) => showPane(Number(e.payload))).catch(() => {});
    // Another window is quitting the app: send what changed in the last second.
    webview?.listen("session-flush", () => {
      saveNow().finally(() => invoke("session_flushed").catch(() => {}));
    }).catch(() => {});
    // A command in another window, or another tab, finished while you were here.
    webview?.listen("notify-toast", (e) => {
      const { title, body, label, tag } = e.payload;
      const show = () => {
        finished = null;
        $("toast").hidden = true;
        invoke("show_pane", { label, tag }).catch(() => {});
      };
      finished = show; // also in the palette, for the keyboard
      toast(`${title} ${body}`, "", show);
    }).catch(() => {});
  }

  // ---------- shared with kerstel.js ----------
  let toastTimer = 0;
  /**
   * Shows a short message. With `onClick`, it stays longer and has a Show button.
   * The button doesn't take the focus from the terminal; the palette offers the
   * same thing for the keyboard.
   */
  function toast(text, kind = "", onClick = null) {
    const el = $("toast");
    el.textContent = text;
    el.className = "toast " + kind + (onClick ? " link" : "");
    el.onclick = onClick && (() => { el.hidden = true; onClick(); });
    if (onClick) {
      const go = document.createElement("button");
      go.type = "button";
      go.className = "toastgo";
      go.textContent = "Show";
      go.addEventListener("mousedown", (e) => e.preventDefault()); // keep the terminal's focus
      el.append(go);
    }
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), onClick ? 8000 : 3200);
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
    refit: () => { for (const p of tabs.active?.layout.panes() ?? []) p.refit(); },
    focusTerminal: () => active()?.focus(),
  };

  // ---------- start ----------
  // A window opened with ⌘N gets its folder from Rust in __KT_START__, and one
  // reopened at launch gets its tabs there. The first window asks Rust for the
  // saved session, which it hands out once.
  (async () => {
    try { home = await invoke("home_dir"); } catch {}
    // Settings first, so the first panes open in the chosen font and colours.
    // The first launch with settings.json brings over what this browser storage
    // kept before, and writes the file even with nothing to bring, so a later
    // launch never takes a new install for an earlier version.
    // Listening first, so a change another window makes meanwhile isn't missed.
    await window.__TAURI__.webviewWindow?.getCurrentWebviewWindow().listen("settings", (e) => takeSettings(e.payload)).catch(() => {});
    const loaded = await invoke("settings_get").catch(() => null);
    takeSettings(loaded);
    if (loaded?.fresh) {
      const saved = await invoke("settings_set", { changes: KTSettings.fromPrefs(earlierPrefs) }).catch(() => null);
      takeSettings(saved);
      if (saved) { // only once they are safe in settings.json
        const kept = readPrefs();
        for (const key of ["fontSize", "hideHints", "notifyAfter", "reopen"]) delete kept[key];
        try { localStorage.setItem("kerstel-terminal", JSON.stringify(kept)); } catch {}
      }
    }
    // After a reload of this page, end the shells its earlier load left behind.
    await invoke("pty_reset_window").catch(() => {});
    const start = window.__KT_START__ ?? {};
    let saved = start.restore;
    if (!saved && window.KT.firstWindow) {
      saved = await invoke("session_restore", { reopen: reopenOn() }).catch(() => null);
    }
    let reopened = false;
    try { reopened = reopenOn() && (await reopenTabs(saved)); }
    catch (e) { console.error("Could not reopen the saved tabs:", e); } // start fresh instead
    if (!reopened) await newTab(start.cwd || home || "/");
    if (quick) return; // never saved: the shortcut brings it back as you left it
    saving = true;
    saveNow();
  })();
})();
