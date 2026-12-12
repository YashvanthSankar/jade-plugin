import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Everything the plugin keeps on disk, under one folder (CLAUDE_PLUGIN_DATA): the last brief per repo, per-session
 * state (task, files touched, throttles), compaction snapshots, background jobs and a small log. Owner-only. The
 * agent key is never written here (only a hash, to notice a new key).
 */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const hash = (s) => createHash("sha256").update(String(s)).digest("hex");

export class Store {
  constructor(dir) {
    this.dir = dir;
  }

  path(...parts) {
    return join(this.dir, ...parts);
  }

  ensure(sub = "") {
    const p = sub ? this.path(sub) : this.dir;
    mkdirSync(p, { recursive: true, mode: 0o700 });
    return p;
  }

  readJson(p) {
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  }

  /** Atomic write (temp file + rename), owner-only. */
  writeJson(p, value) {
    const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, p);
  }

  /* ---------- the last brief per repo ---------- */

  cacheFile(server, root) {
    return this.path("cache", `${hash(`${server}\n${root}`).slice(0, 32)}.json`);
  }

  saveBrief(server, root, keyHash, brief, now = Date.now()) {
    this.ensure("cache");
    this.writeJson(this.cacheFile(server, root), { v: 1, server, root, keyHash, brief, at: now });
  }

  /** The cached brief for this repo, if it was made with this key and is younger than `maxAgeMs`. */
  loadBrief(server, root, keyHash, maxAgeMs, now = Date.now()) {
    const c = this.readJson(this.cacheFile(server, root));
    if (!c || c.v !== 1 || c.keyHash !== keyHash || !c.brief || typeof c.brief.text !== "string") return null;
    const age = now - Number(c.at);
    if (!(age >= 0 && age <= maxAgeMs)) return null;
    return { brief: c.brief, age };
  }

  dropBrief(server, root) {
    rmSync(this.cacheFile(server, root), { force: true });
  }

  /* ---------- one-time notices per repo (kept apart from the brief cache, which is dropped) ---------- */

  noticeFile(server, root) {
    return this.path("notices", `${hash(`${server}\n${root}`).slice(0, 32)}.json`);
  }

  /** True when the notice `kind` was shown for this repo in the last `maxAgeMs`. */
  noticeShown(server, root, kind, maxAgeMs, now = Date.now()) {
    const at = Number(this.readJson(this.noticeFile(server, root))?.[kind]);
    return Number.isFinite(at) && now - at >= 0 && now - at < maxAgeMs;
  }

  markNotice(server, root, kind, now = Date.now()) {
    this.ensure("notices");
    const p = this.noticeFile(server, root);
    this.writeJson(p, { ...(this.readJson(p) ?? {}), [kind]: now });
  }

  /* ---------- per session ---------- */

  sid(sessionId) {
    const s = String(sessionId ?? "");
    return /^[A-Za-z0-9_-]{1,100}$/.test(s) ? s : hash(s || "no-session").slice(0, 32);
  }

  sessionFile(sessionId, ext = "json") {
    return this.path("sessions", `${this.sid(sessionId)}.${ext}`);
  }

  loadSession(sessionId) {
    return this.readJson(this.sessionFile(sessionId)) ?? {};
  }

  /**
   * An exclusive lock shared by every process of a session (a `wx`-created file). Waits up to `waitMs`; a lock older
   * than 30 s belongs to a process that died and is taken over. Returns a release function, or null.
   */
  lock(sessionId, name, waitMs = 0) {
    this.ensure("sessions");
    const p = this.sessionFile(sessionId, `${name}.lock`);
    const until = Date.now() + waitMs;
    for (let tries = 0; tries < 1000; tries++) {
      try {
        closeSync(openSync(p, "wx", 0o600));
        return () => rmSync(p, { force: true });
      } catch {
        try {
          if (Date.now() - statSync(p).mtimeMs > 30_000) rmSync(p, { force: true });
        } catch {
          // released meanwhile: try again
        }
      }
      if (tries > 0 && Date.now() >= until) return null;
      if (Date.now() < until) sleepSync(10);
    }
    return null;
  }

  /** Merges `patch` into the session's state: read, merge and atomic write under the session's state lock. */
  updateSession(sessionId, patch) {
    const release = this.lock(sessionId, "state", 500);
    try {
      const next = { ...this.loadSession(sessionId), ...patch };
      this.writeJson(this.sessionFile(sessionId), next);
      return next;
    } finally {
      release?.();
    }
  }

  /**
   * Like updateSession, but the patch is computed from the state as read under the lock (`fn(state)` returns the
   * patch, or null to change nothing). For changes that build on what is there (a task list, one item at a time).
   */
  mutateSession(sessionId, fn) {
    const release = this.lock(sessionId, "state", 1000);
    if (!release) return null;
    try {
      const cur = this.loadSession(sessionId);
      const patch = fn(cur);
      if (!patch) return cur;
      const next = { ...cur, ...patch };
      this.writeJson(this.sessionFile(sessionId), next);
      return next;
    } finally {
      release();
    }
  }

  /** Files touched, appended one per line (several PostToolUse hooks can run at once; appends don't clash). */
  addTouched(sessionId, files) {
    if (!files.length) return;
    this.ensure("sessions");
    appendFileSync(this.sessionFile(sessionId, "touched"), `${files.join("\n")}\n`, { mode: 0o600 });
  }

  touched(sessionId) {
    try {
      return [...new Set(readFileSync(this.sessionFile(sessionId, "touched"), "utf8").split("\n").filter(Boolean))];
    } catch {
      return [];
    }
  }

  /** Counts an event (e.g. a shell command) without reading the state file: one byte per event. */
  tick(sessionId, name) {
    this.ensure("sessions");
    appendFileSync(this.sessionFile(sessionId, name), "1", { mode: 0o600 });
  }

  ticks(sessionId, name) {
    try {
      return statSync(this.sessionFile(sessionId, name)).size;
    } catch {
      return 0;
    }
  }

  /**
   * A throttle shared by every process of a session: true (and the window starts now) when `name` last fired more
   * than `everyMs` ago. The window is checked again after the lock is taken, so two racing hooks post once.
   */
  claimWindow(sessionId, name, everyMs, now = Date.now()) {
    const marker = this.sessionFile(sessionId, `${name}.at`);
    const last = () => {
      try {
        return statSync(marker).mtimeMs;
      } catch {
        return 0;
      }
    };
    if (now - last() < everyMs) return false;
    const release = this.lock(sessionId, name, 200);
    if (!release) return false;
    try {
      if (now - last() < everyMs) return false;
      this.stamp(sessionId, name, now);
      return true;
    } finally {
      release();
    }
  }

  /** Marks `name` as just fired without checking (a manual checkpoint resets the auto one's window). */
  stamp(sessionId, name, now = Date.now()) {
    this.ensure("sessions");
    const marker = this.sessionFile(sessionId, `${name}.at`);
    try {
      utimesSync(marker, now / 1000, now / 1000);
    } catch {
      closeSync(openSync(marker, "w", 0o600));
      utimesSync(marker, now / 1000, now / 1000);
    }
  }

  /* ---------- compaction snapshots ---------- */

  snapshot(sessionId, value, now = Date.now()) {
    const dir = this.ensure("snapshots");
    const p = join(dir, `${this.sid(sessionId)}-${now}.json`);
    this.writeJson(p, value);
    // Keep the 20 newest.
    const all = readdirSync(dir).filter((f) => f.endsWith(".json")).sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
    for (const f of all.slice(20)) rmSync(join(dir, f), { force: true });
    return p;
  }

  /* ---------- background jobs ---------- */

  writeJob(job) {
    const dir = this.ensure("jobs");
    const p = join(dir, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
    this.writeJson(p, job);
    return p;
  }

  /** Reads and deletes a job file; only files inside this store's jobs folder. */
  takeJob(p) {
    const dir = this.path("jobs");
    if (!String(p).startsWith(dir)) return null;
    const job = this.readJson(p);
    rmSync(p, { force: true });
    return job;
  }

  /** Removes session files and jobs older than `maxAgeMs` (a week), cached briefs and notices older than `keepMs` (30 days). Best effort. */
  sweep(maxAgeMs = 7 * 24 * 3600_000, now = Date.now(), keepMs = 30 * 24 * 3600_000) {
    // Sessions and jobs after a week; cached briefs and per-repo notices after 30 days.
    for (const [sub, age] of [["sessions", maxAgeMs], ["jobs", maxAgeMs], ["cache", keepMs], ["notices", keepMs]]) {
      let names = [];
      try {
        names = readdirSync(this.path(sub));
      } catch {
        continue;
      }
      for (const n of names.slice(0, 2000)) {
        const p = this.path(sub, n);
        try {
          if (now - statSync(p).mtimeMs > age) rmSync(p, { force: true });
        } catch {
          // gone already
        }
      }
    }
  }

  /** A log line for the background work (JADE_PLUGIN_DEBUG=1 for more). Capped at 256 KB by starting over. */
  log(line) {
    try {
      this.ensure();
      const p = this.path("plugin.log");
      try {
        if (statSync(p).size > 256 * 1024) rmSync(p, { force: true });
      } catch {
        // new file
      }
      appendFileSync(p, `${new Date().toISOString()} ${redactKeys(line)}\n`, { mode: 0o600 });
    } catch {
      // never fail on logging
    }
  }
}

/** Jade keys never reach a log or a request body by accident. */
export const redactKeys = (s) => String(s).replace(/\b(jade|stw)_live_[A-Za-z0-9_-]+/g, "$1_live_…");
