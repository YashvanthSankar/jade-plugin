import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Everything the plugin keeps on disk, under one folder (CLAUDE_PLUGIN_DATA): the last brief per repo, per-session
 * state (task, files touched, throttles), compaction snapshots, background jobs and a small log. Owner-only. The
 * agent key is never written here (only a hash, to notice a new key).
 */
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

  /** Merges `patch` into the session's state (last writer wins per field; good enough for these few fields). */
  updateSession(sessionId, patch) {
    this.ensure("sessions");
    const next = { ...this.loadSession(sessionId), ...patch };
    this.writeJson(this.sessionFile(sessionId), next);
    return next;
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
   * than `everyMs` ago. Uses a marker file's mtime plus an exclusive lock, so two hooks racing post once.
   */
  claimWindow(sessionId, name, everyMs, now = Date.now()) {
    this.ensure("sessions");
    const marker = this.sessionFile(sessionId, `${name}.at`);
    let last = 0;
    try {
      last = statSync(marker).mtimeMs;
    } catch {
      last = 0;
    }
    if (now - last < everyMs) return false;
    const lock = this.sessionFile(sessionId, `${name}.lock`);
    let fd;
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch {
      // Someone holds it. A lock older than a minute is from a process that died: take it over.
      try {
        if (now - statSync(lock).mtimeMs < 60_000) return false;
        rmSync(lock, { force: true });
        fd = openSync(lock, "wx", 0o600);
      } catch {
        return false;
      }
    }
    try {
      try {
        utimesSync(marker, now / 1000, now / 1000);
      } catch {
        closeSync(openSync(marker, "w", 0o600));
        utimesSync(marker, now / 1000, now / 1000);
      }
    } finally {
      closeSync(fd);
      rmSync(lock, { force: true });
    }
    return true;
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

  /** Removes session files and jobs older than `maxAgeMs` (a week by default). Best effort. */
  sweep(maxAgeMs = 7 * 24 * 3600_000, now = Date.now()) {
    for (const sub of ["sessions", "jobs"]) {
      let names = [];
      try {
        names = readdirSync(this.path(sub));
      } catch {
        continue;
      }
      for (const n of names.slice(0, 2000)) {
        const p = this.path(sub, n);
        try {
          if (now - statSync(p).mtimeMs > maxAgeMs) rmSync(p, { force: true });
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
