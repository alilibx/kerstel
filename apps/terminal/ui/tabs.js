// The tabs of one window, as plain data: which tabs there are, in what order,
// which one is active, their fixed names, and which finished a command while
// you were looking elsewhere. No DOM here, so `bun test` can cover it.
(() => {
  "use strict";

  class TabList {
    constructor() {
      /** @type {{ id: number, layout: any, name: string, activity: null | "ok" | "bad" }[]} */
      this.tabs = [];
      this.activeId = null;
      this.seq = 0;
    }

    get active() { return this.find(this.activeId); }
    get length() { return this.tabs.length; }
    find(id) { return this.tabs.find((t) => t.id === id) ?? null; }
    indexOf(id) { return this.tabs.findIndex((t) => t.id === id); }

    /** Adds a tab after the active one (or at the end) and makes it active. */
    add(layout) {
      const tab = { id: ++this.seq, layout, name: "", activity: null };
      const at = this.activeId == null ? this.tabs.length : this.indexOf(this.activeId) + 1;
      this.tabs.splice(at, 0, tab);
      this.activate(tab.id);
      return tab;
    }

    /** Makes a tab active and clears its activity mark. Returns it, or null. */
    activate(id) {
      const tab = this.find(id);
      if (!tab) return null;
      this.activeId = id;
      tab.activity = null;
      return tab;
    }

    /** Removes a tab. When it was active, the tab to its right (or else its left) becomes active. */
    remove(id) {
      const i = this.indexOf(id);
      if (i < 0) return null;
      const [tab] = this.tabs.splice(i, 1);
      if (this.activeId === id) {
        const next = this.tabs[i] ?? this.tabs[i - 1] ?? null;
        this.activeId = null;
        if (next) this.activate(next.id);
      }
      return tab;
    }

    /** Moves the active tab by `delta` places in the cycle, wrapping around. */
    step(delta) {
      if (!this.tabs.length) return null;
      const n = this.tabs.length;
      const i = Math.max(0, this.indexOf(this.activeId));
      return this.activate(this.tabs[(((i + delta) % n) + n) % n].id);
    }

    /** Goes to tab `n` (1 to 8), or to the last tab for 9, as ⌘1 to ⌘9 do. */
    go(n) {
      const tab = n === 9 ? this.tabs[this.tabs.length - 1] : this.tabs[n - 1];
      return tab ? this.activate(tab.id) : null;
    }

    /** Moves a tab to position `to` (0-based, clamped). */
    move(id, to) {
      const i = this.indexOf(id);
      if (i < 0) return;
      const [tab] = this.tabs.splice(i, 1);
      this.tabs.splice(Math.max(0, Math.min(to, this.tabs.length)), 0, tab);
    }

    /** Gives a tab a fixed name. An empty name goes back to the automatic title. */
    rename(id, name) {
      const tab = this.find(id);
      if (tab) tab.name = String(name ?? "").trim();
    }

    /** Notes that a command finished in a tab, unless it is the one in view. */
    mark(id, ok) {
      const tab = this.find(id);
      if (tab && id !== this.activeId) tab.activity = ok ? "ok" : "bad";
    }
  }

  (typeof window !== "undefined" ? window : globalThis).KTTabs = { TabList };
})();
