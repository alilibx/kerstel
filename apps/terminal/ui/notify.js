// What Kerstel Terminal says when a long command finishes out of sight. Kept
// apart from app.js so it can be tested.
(() => {
  "use strict";

  /** Words that run the next word as the program, such as `sudo make`. */
  const WRAPPERS = new Set(["sudo", "doas", "env", "time", "nohup", "exec", "command", "builtin", "nice", "caffeinate"]);
  /** Commands that only set things up for the next one, such as `cd app && npm test`. */
  const SETUP = new Set(["cd", "pushd", "popd", "export", "source", ".", "set", "unset", "alias"]);
  /** What a program's name looks like. Anything else is never shown, in case it is a value. */
  const NAME = /^[\w.+@-]{1,40}$/;

  /**
   * The name of the program a command line runs, never its arguments, which can
   * hold tokens: `TOKEN=x ./node_modules/.bin/vite build` is "vite". Skips
   * `VAR=value` settings, wrappers like `sudo`, and set-up commands like `cd`.
   */
  function programName(cmd) {
    let setup = null;
    for (const part of String(cmd ?? "").split(/&&|\|\||;|\n/)) {
      const words = part.split("|")[0].trim().split(/\s+/).filter(Boolean);
      let i = 0;
      for (;;) {
        while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i++;
        const next = words[i + 1];
        if (WRAPPERS.has(words[i]) && next && !next.startsWith("-")) i++;
        else break;
      }
      if (i >= words.length) continue;
      const name = words[i].replace(/^.*\//, "");
      if (!NAME.test(name)) continue;
      if (SETUP.has(name)) { setup ??= name; continue; }
      return name;
    }
    return setup ?? "A command";
  }

  /** "48s", "2m 3s", "1h 5m". */
  function duration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60), sr = s % 60;
    if (m < 60) return sr ? `${m}m ${sr}s` : `${m}m`;
    const h = Math.floor(m / 60), mr = m % 60;
    return mr ? `${h}h ${mr}m` : `${h}h`;
  }

  /** True when a command ran long enough to tell you about: `after` is in seconds, 0 is off. */
  function long(ms, after) {
    return after > 0 && ms >= after * 1000;
  }

  /** "npm finished ✓" and "in 2m 3s · ~/code/app", or "cargo failed ✕ 101". */
  function message(cmd, code, ms, where) {
    const name = programName(cmd);
    const title = code ? `${name} failed ✕ ${code}` : `${name} finished ✓`;
    return { title, body: `in ${duration(ms)}` + (where ? ` · ${where}` : "") };
  }

  (typeof window !== "undefined" ? window : globalThis).KTNotify = { programName, duration, long, message };
})();
