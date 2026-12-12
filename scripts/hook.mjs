#!/usr/bin/env node
/**
 * The jade plugin's hooks, one entry point: `node hook.mjs <event>`.
 *
 * Rules every event keeps (Claude Code must not notice us unless we have something to say):
 *  - exit 0 on every path, including errors (fail open); never `decision: block`;
 *  - stdout only for SessionStart's brief (the task's, else the repo's project brief, else one line), and for people's
 *    comments that came back while PostToolUse updated the task's checklist (Jade counts them as read, so Claude gets
 *    them on its next turn); nothing else prints;
 *  - SessionStart answers within ~0.75 s (live, else the last brief for this repo, else nothing);
 *  - network work after a turn (Stop, PreCompact, SessionEnd) runs in a detached background process.
 */
import { closeSync, openSync, realpathSync, rmSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ApiError, call } from "./lib/api.mjs";
import { CONTEXT_CAP, budgetFromEnv, clean, emptyLine, fetchBrief, fetchRepoBrief, formatContext, pausedLine, unlinkedLine } from "./lib/brief.mjs";
import { repoClaudeMdHashes } from "./lib/claudemd.mjs";
import { checkpointDraft, clip, manualCheckpointIn, progressSummary, progressText, redactSecrets, statsSignature } from "./lib/capture.mjs";
import { dataDir, disabled, resolveAuth } from "./lib/config.mjs";
import { changedFiles, diffStats, repoInfo, repoRelative, secretishPath } from "./lib/git.mjs";
import { Store, hash } from "./lib/state.mjs";
import { findTask } from "./lib/task.mjs";
import { applyTaskTool, fromTodoWrite, normStep, planChanges, stepsFromPlan, todoSignature } from "./lib/todos.mjs";

const env = process.env;
/** SessionStart's answer is due this long after the process started (Node's own startup included). */
/** Windows starts processes slowly (Node itself, the refresh worker), so it answers sooner to stay under a second. */
const DEADLINE_MS = Number(env.JADE_PLUGIN_DEADLINE_MS) > 0 ? Number(env.JADE_PLUGIN_DEADLINE_MS) : process.platform === "win32" ? 500 : 650;
/** Hard stops per event, whatever is still running (fail open). SessionEnd has 1.5 s in all. */
const HARD_STOP_MS = { "session-start": 2500, stop: 2500, "pre-compact": 4000, "session-end": 1200 };
const CACHE_MAX_AGE_MS = 24 * 3600_000;
const PROGRESS_EVERY_MS = 2 * 60_000;
const CHECKPOINT_EVERY_MS = 5 * 60_000;
const TASK_RECHECK_MS = 2 * 60_000;
const HEARTBEAT_EVERY_MS = 10 * 60_000;
const CLIENT = "Claude Code";
/** Claude Code's list mirrored into the task's checklist: at most one sync per 5 s, after a short wait for a burst. */
const envMs = (name, dflt) => (env[name] !== undefined && env[name] !== "" && Number(env[name]) >= 0 ? Number(env[name]) : dflt);
const TODO_EVERY_MS = envMs("JADE_PLUGIN_TODO_EVERY_MS", 5000);
const TODO_SETTLE_MS = envMs("JADE_PLUGIN_TODO_SETTLE_MS", 1000);
/** One process stops starting syncs (and requests) after this long; what is left goes with the next event. */
const TODO_BUDGET_MS = 20_000;
/** Plan writes per sync (one replace plus ticks); the rest go in the next. */
const TODO_MAX_WRITES = 25;
const TODO_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "ExitPlanMode"]);
/** The "not linked" line shows at most once per repo in this long. */
const UNLINKED_NOTICE_MS = 30 * 24 * 3600_000;
/** Work SessionStart leaves until its answer is on stdout. */
let afterAnswer = null;

/** Reads the hook's JSON input; {} when there is none (run by hand) or it isn't JSON. */
function readStdin(ms = 400) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({});
    let buf = "";
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        process.stdin.destroy();
      } catch {
        // already closed
      }
      try {
        const v = JSON.parse(buf);
        resolve(v && typeof v === "object" ? v : {});
      } catch {
        resolve({});
      }
    };
    const timer = setTimeout(done, ms);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => {
      buf += d;
      if (buf.length > 4_000_000) done();
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

const cwdOf = (input) => (typeof input.cwd === "string" && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd();
const keyId = (auth) => hash(auth.key).slice(0, 16);
const meta = (info) => ({ client: CLIENT, ...(info?.repo ? { repo: info.repo.slice(0, 100) } : {}), ...(info?.branch ? { branch: info.branch.slice(0, 100) } : {}) });

/* ---------------------------------------------------------------- SessionStart */

/**
 * The live path: which task, which files, then the brief. When this key holds no task here, `{ task: null, repo }`:
 * the repo-level brief (the project's rules and where work stands), or what to say when there is none (see
 * fetchRepoBrief). Outside a git repo, `{ task: null }` and nothing is asked. The repo-level brief is asked for at the
 * same time as the task lookup (one round trip less when there is no task; its answer is unused when there is one).
 * `seen.noTask` is set once the lookup has said there is no task here, so a fallback never serves a task's brief.
 */
async function liveBrief(auth, cwd, timeoutMs, infoP = repoInfo(cwd), session = undefined, seen = {}) {
  const filesP = infoP.then((i) => (i ? changedFiles(i.root) : []));
  const ctxP = infoP.then((info) => ({ info, opts: { timeoutMs, budget: budgetFromEnv(env), claudeMd: info ? repoClaudeMdHashes(info.root) : [], session } }));
  const repoP = ctxP.then(async ({ info, opts }) => (info ? fetchRepoBrief(auth, info, await filesP, opts) : null)).then(
    (v) => ({ v }),
    (e) => ({ e }),
  );
  const ref = await findTask(auth, infoP, timeoutMs);
  const { info, opts } = await ctxP;
  if (!ref) {
    seen.noTask = true;
    const r = await repoP;
    if (r.e) throw r.e;
    return { task: null, info, repo: r.v };
  }
  const brief = await fetchBrief(auth, ref, await filesP, opts);
  return { task: ref, brief, info };
}

async function sessionStart(input, store, auth) {
  const started = Date.now() - Math.round(process.uptime() * 1000);
  if (input.source === "resume" || input.source === "fork") return null; // the brief is already in that transcript
  const cwd = cwdOf(input);
  const sid = input.session_id;
  const kid = keyId(auth);
  let info = null;
  const infoP = repoInfo(cwd).then((i) => (info = i));
  const seen = {};
  const live = liveBrief(auth, cwd, 4000, infoP, sid, seen).then(
    (v) => ({ ok: v }),
    (e) => ({ err: e }),
  );
  const left = () => Math.max(50, DEADLINE_MS - (Date.now() - started));
  const res = await Promise.race([live, new Promise((r) => setTimeout(() => r({ timeout: true }), left()))]);
  // The cache is keyed by the repo root: wait for git (still within the deadline) when the network failed first.
  if (!res.ok) await Promise.race([infoP, new Promise((r) => setTimeout(r, left()))]);
  const root = info?.root ?? cwd;

  if (res.ok) {
    const { task, brief, repo } = res.ok;
    store.updateSession(sid, { task, taskCheckedAt: Date.now(), root, repo: info?.repo ?? "", branch: info?.branch ?? "" });
    if (!task) {
      // No task here: the repo's project brief (cached like a task's), else one short line, else nothing.
      if (repo?.kind === "repo") {
        store.saveBrief(auth.server, root, kid, repo);
        return formatContext(repo);
      }
      store.dropBrief(auth.server, root);
      if (repo?.kind === "empty") return emptyLine(repo.project);
      // Never on every session: once per repo in 30 days, and never for a repo with no remote (scratch folders).
      if (repo?.kind === "unlinked" && info?.hasRemote && !store.noticeShown(auth.server, root, "unlinked", UNLINKED_NOTICE_MS)) {
        store.markNotice(auth.server, root, "unlinked");
        return unlinkedLine();
      }
      return null;
    }
    if (!brief) return null;
    if (brief.paused) {
      // A person paused this run: no brief (and no cached one), one line saying so.
      store.dropBrief(auth.server, root);
      return pausedLine(task);
    }
    store.saveBrief(auth.server, root, kid, brief);
    return formatContext(brief);
  }
  if (res.err instanceof ApiError && (res.err.status === 401 || res.err.status === 403)) {
    store.dropBrief(auth.server, root);
    return null;
  }
  // Offline, slow or failing: the last brief for this repo, labelled with its age.
  let cached = store.loadBrief(auth.server, root, kid, CACHE_MAX_AGE_MS);
  // The lookup already said this key holds no task here: only a repo-level copy (no task) may stand in.
  if (cached && seen.noTask && cached.brief.task) cached = null;
  // The refresh starts after the answer is written (starting a process is slow on Windows).
  if (res.timeout) afterAnswer = () => spawnWorker(store, { kind: "refresh", cwd, sid });
  if (!cached) return null;
  store.updateSession(sid, { task: cached.brief.task ?? null, taskCheckedAt: Date.now(), root, repo: info?.repo ?? "", branch: info?.branch ?? "" });
  return formatContext(cached.brief, { cachedAgeMs: cached.age });
}

/* ---------------------------------------------------------------- shared by the capture events */

/** The session's repo (from state, else git) and task (from state, else the API at most every 2 minutes). */
async function sessionContext(store, auth, sid, cwd, { resolveTask = true } = {}) {
  let st = store.loadSession(sid);
  if (!st.root) {
    const i = await repoInfo(cwd);
    st = store.updateSession(sid, { root: i?.root ?? cwd, repo: i?.repo ?? "", branch: i?.branch ?? "" });
  }
  const info = { root: st.root, repo: st.repo, branch: st.branch };
  let task = st.task;
  const stale = !task && Date.now() - Number(st.taskCheckedAt ?? 0) > TASK_RECHECK_MS;
  if (resolveTask && stale) {
    // One lookup at a time per session; the others go on without a task. "No task" is then cached for 2 minutes.
    const release = store.lock(sid, "lookup", 0);
    if (release) {
      try {
        const again = store.loadSession(sid);
        if (again.task || Date.now() - Number(again.taskCheckedAt ?? 0) <= TASK_RECHECK_MS) {
          st = again;
          task = again.task;
        } else {
          task = await findTask(auth, info).catch(() => null);
          st = store.updateSession(sid, { task: task ?? null, taskCheckedAt: Date.now() });
        }
      } finally {
        release();
      }
    } else task = null;
  }
  return { st, info, task: task || null };
}

/** Forget the task for this session (finished, released, or no longer this key's). */
const dropTask = (store, sid) => store.updateSession(sid, { task: null, taskCheckedAt: Date.now() });

const gone = (e) => e instanceof ApiError && (e.status === 404 || e.status === 409 || e.status === 403);

/**
 * Sends what happened since the last update, at most every 2 minutes: `POST /events` with a progress line and the
 * files touched (paths only). Servers without events get the older one-line progress (file names in the text). The
 * events call doesn't renew the task's claim, so a progress line (no file names) also goes out every 10 minutes.
 */
async function flushProgress(store, auth, sid, cwd, { force = false } = {}) {
  const { st, info, task } = await sessionContext(store, auth, sid, cwd);
  if (!task) return;
  const touched = store.touched(sid);
  const cmds = store.ticks(sid, "cmds");
  const newFiles = touched.slice(Number(st.progressFiles ?? 0));
  const newCmds = Math.max(0, cmds - Number(st.progressCmds ?? 0));
  if (!newFiles.length && !newCmds) return;
  if (!force && !store.claimWindow(sid, "progress", PROGRESS_EVERY_MS)) return;
  const summary = progressSummary(newFiles.length, newCmds);
  const legacy = () => call(auth, "POST", `/tasks/${encodeURIComponent(task)}/progress`, { session: sid, body: { note: progressText(newFiles, newCmds), ...meta(info) } });
  try {
    try {
      const events = [{ kind: "progress", text: summary }];
      if (newFiles.length) events.push({ kind: "files", files: newFiles.slice(0, 100).map((path) => ({ path })) });
      await call(auth, "POST", "/events", { session: sid, body: { task, client: CLIENT, events } });
      if (force || store.claimWindow(sid, "heartbeat", HEARTBEAT_EVERY_MS)) {
        await call(auth, "POST", `/tasks/${encodeURIComponent(task)}/progress`, { session: sid, body: { note: summary, ...meta(info) } });
      }
    } catch (e) {
      if (!(e instanceof ApiError && (e.status === 404 || e.status === 405) && e.body?.code !== "paused")) throw e;
      await legacy();
    }
    store.updateSession(sid, { progressFiles: touched.length, progressCmds: cmds });
  } catch (e) {
    if (gone(e)) dropTask(store, sid);
    else throw e;
  }
}

/**
 * Saves a checkpoint draft when the branch changed since the last one: done (and next, if the agent said) from its
 * last message, files from git's line counts. Without `force`, at most every 5 minutes.
 */
async function maybeCheckpoint(store, auth, sid, cwd, message, { force = false } = {}) {
  // Stop and SessionEnd workers can run at once: one checkpoint at a time per session, state re-read under the lock.
  const release = store.lock(sid, "checkpoint-post", 8000);
  if (!release) return;
  try {
    await checkpointLocked(store, auth, sid, cwd, message, force);
  } finally {
    release();
  }
}

async function checkpointLocked(store, auth, sid, cwd, message, force) {
  const { st, info, task } = await sessionContext(store, auth, sid, cwd);
  if (!task) return;
  // Only a session that worked (edited files or ran commands) saves one: a session that only read or talked must not
  // replace the last real checkpoint.
  if (!store.touched(sid).length && store.ticks(sid, "cmds") === 0) return;
  const stats = await diffStats(info.root || cwd);
  const sig = statsSignature(stats);
  if (sig === st.checkpointSig) return;
  const draft = checkpointDraft(message ?? st.lastMessage ?? "", stats);
  if (!draft.done) return;
  if (!force && !store.claimWindow(sid, "checkpoint", CHECKPOINT_EVERY_MS)) return;
  try {
    await call(auth, "POST", `/tasks/${encodeURIComponent(task)}/checkpoint`, { session: sid, body: { done: draft.done, next: draft.next, ...(draft.files.length ? { files: draft.files } : {}) } });
    store.updateSession(sid, { checkpointSig: sig, checkpointAt: Date.now() });
  } catch (e) {
    if (gone(e)) dropTask(store, sid);
    else throw e;
  }
}

/* ---------------------------------------------------------------- PostToolUse (async) */

const real = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
};

/** The file relative to the repo; also through symlinks (macOS /var → /private/var, a linked home folder). */
function relativeToRepo(file, root) {
  if (typeof file !== "string" || !file || secretishPath(file)) return null;
  return repoRelative(file, root) ?? repoRelative(real(file), real(root));
}

const JADE_MCP = /^mcp__(?:jade|plugin_jade_jade)__([a-z_]+)$/;

/** Returns what to print (people's comments from a checklist sync), or nothing. */
async function postToolUse(input, store, auth) {
  const sid = input.session_id;
  const cwd = cwdOf(input);
  const tool = String(input.tool_name ?? "");
  const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  if (TODO_TOOLS.has(tool)) {
    if (!captureTodos(store, sid, tool, ti, input.tool_response)) return;
    return commentsOutput(await syncTodos(store, auth, sid, cwd));
  }
  const { st } = await sessionContext(store, auth, sid, cwd, { resolveTask: false });

  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const rel = relativeToRepo(ti.file_path ?? ti.notebook_path, st.root || cwd);
    if (rel) store.addTouched(sid, [rel]);
  } else if (tool === "Bash") {
    const cmd = String(ti.command ?? "");
    const manual = manualCheckpointIn(cmd);
    if (manual) return manualCheckpoint(store, sid, st, cwd, manual);
    if (/\bjadectl(?:@[\w.-]+)?\s+progress\b/.test(cmd)) return store.stamp(sid, "progress");
    if (/\bjadectl(?:@[\w.-]+)?\s+(?:next|claim)\b/.test(cmd)) return recheckTask(store, sid);
    store.tick(sid, "cmds");
  } else {
    const m = JADE_MCP.exec(tool);
    if (!m) return;
    if (m[1] === "checkpoint") return manualCheckpoint(store, sid, st, cwd, "checkpoint");
    if (m[1] === "complete_task" || m[1] === "release_task") return manualCheckpoint(store, sid, st, cwd, "done");
    if (m[1] === "report_progress") return store.stamp(sid, "progress");
    if (m[1] === "claim_task" || m[1] === "next_task") return recheckTask(store, sid);
    return;
  }
  await flushProgress(store, auth, sid, cwd);
  // A list change that didn't go out yet (a sync that ran out of time or failed) goes with the next edit or command.
  if (st.todos?.items?.length && !st.todoSync?.off && st.todoSync?.sig !== todoSignature(st.todos.items)) {
    return commentsOutput(await syncTodos(store, auth, sid, cwd));
  }
}

/* ---------------------------------------------------------------- Claude Code's list → the task's checklist */

/**
 * Keeps the session's own list (TodoWrite's, the task tools', or the approved plan's steps) in the session state.
 * Text is redacted and trimmed here, so nothing else is ever stored or sent. True when the list changed.
 */
function captureTodos(store, sid, tool, ti, response) {
  const before = store.loadSession(sid).todos?.items;
  const next = store.mutateSession(sid, (st) => {
    const cur = st.todos && Array.isArray(st.todos.items) ? st.todos : null;
    if (tool === "TodoWrite") return { todos: { source: "todo", items: fromTodoWrite(ti), at: Date.now() } };
    if (tool === "ExitPlanMode") {
      // An approved plan only stands in until Claude keeps a list of its own; it never replaces that list.
      if (cur && cur.source !== "plan" && cur.items.length) return null;
      const r = response && typeof response === "object" ? response : {};
      const plan = typeof r.plan === "string" ? r.plan : typeof ti.plan === "string" ? ti.plan : "";
      const items = stepsFromPlan(plan).map((text) => ({ text, status: "pending" }));
      return items.length ? { todos: { source: "plan", items, at: Date.now() } } : null;
    }
    const items = applyTaskTool(cur?.source === "tasks" ? cur.items : [], tool, ti, response);
    return items ? { todos: { source: "tasks", items, at: Date.now() } } : null;
  });
  const after = next?.todos?.items;
  return !!after && JSON.stringify(after) !== JSON.stringify(before);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends the session's list to the task's checklist when it changed: at most once per 5 s per session, one process
 * at a time (a busy one picks up what the others captured). Only for a task this session holds. Never throws.
 * Returns people's comments that came back with the plan writes.
 */
async function syncTodos(store, auth, sid, cwd) {
  const release = store.lock(sid, "todo-sync", 0);
  if (!release) return [];
  const said = [];
  const t0 = Date.now();
  const deadline = t0 + TODO_BUDGET_MS;
  try {
    for (let round = 0; round < 4; round++) {
      const now = store.loadSession(sid);
      // After a sync: go on only when the list changed meanwhile (another hook captured more).
      if (round > 0 && (!now.todos?.items?.length || now.todoSync?.sig === todoSignature(now.todos.items))) break;
      const last = Number(now.todoSync?.at ?? 0);
      const wait = Math.max(round === 0 ? TODO_SETTLE_MS : 0, last + TODO_EVERY_MS - Date.now());
      if (Date.now() + wait > deadline) break;
      if (wait > 0) await sleep(wait);
      const { st, task } = await sessionContext(store, auth, sid, cwd);
      const items = st.todos?.items ?? [];
      const prev = st.todoSync ?? {};
      if (!task || !items.length || prev.off) break;
      const sig = todoSignature(items);
      // Sent already: to this task, or (the session took another task since) to the task the list was made for.
      if (prev.sig === sig) break;
      store.updateSession(sid, { todoSync: { ...prev, at: Date.now() } });
      try {
        const r = await pushTodos(auth, sid, task, items, prev, deadline, said);
        store.updateSession(sid, { todoSync: { task, owned: r.owned, at: Date.now(), ...(r.complete ? { sig } : { sig: prev.task === task ? prev.sig : null }) } });
        if (!r.complete) break;
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 405)) {
          // A Jade without task pages (or the task is gone): stop trying in this session.
          store.updateSession(sid, { todoSync: { ...prev, off: true, at: Date.now() } });
        } else if (gone(e)) dropTask(store, sid);
        else store.log(`todos: ${e?.message ?? e}`);
        break;
      }
    }
  } catch (e) {
    store.log(`todos: ${e?.message ?? e}`);
  } finally {
    release();
  }
  return said;
}

/**
 * One sync: read the task's checklist (`GET /pages/task/:ref`, which marks nothing read), then set it (`POST
 * /pages/task/:ref/plan` with steps) when it is empty or the plugin's own, and tick steps (`{ step, state }`).
 */
async function pushTodos(auth, sid, task, items, prev, deadline, said) {
  const path = `/pages/task/${encodeURIComponent(task)}`;
  const page = await call(auth, "GET", path, { session: sid, timeoutMs: 6000, maxBytes: 4 * 1024 * 1024 });
  if (!Array.isArray(page?.plan)) throw new ApiError(404, "no_plan");
  const server = page.plan.map((b) => ({ text: String(b?.body?.text ?? ""), state: b?.body?.state ?? "todo", by: b?.author?.type ?? null }));
  // The plugin's own checklist: the one it wrote for this task in this session, text unchanged, written by an agent.
  const owned =
    prev.task === task &&
    Array.isArray(prev.owned) &&
    prev.owned.length === server.length &&
    server.every((s, i) => s.by === "agent" && normStep(s.text) === prev.owned[i]);
  const { replace, ticks } = planChanges(server, items, { owned });
  let mine = owned ? prev.owned : null;
  const post = async (body) => {
    const r = await call(auth, "POST", `${path}/plan`, { session: sid, body, timeoutMs: 4000 });
    if (typeof r?.commentsText === "string" && r.commentsText.trim()) said.push(r.commentsText);
  };
  let writes = 0;
  if (replace) {
    await post({ steps: replace });
    writes++;
    mine = replace.map(normStep);
  }
  for (const t of ticks) {
    if (writes >= TODO_MAX_WRITES || Date.now() > deadline) return { complete: false, owned: mine };
    await post(t);
    writes++;
  }
  return { complete: true, owned: mine };
}

/** People's comments for Claude's next turn (an async hook's additionalContext), redacted and capped. */
function commentsOutput(said) {
  if (!said?.length) return;
  const text = redactSecrets(clean(said.join("\n\n"))).trim();
  if (!text) return;
  const head = "Jade: people's comments on your task (they came back while the jade plugin updated its checklist; Jade counts them as read):\n";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: clip(head + text, CONTEXT_CAP - 100) } });
}

/** The agent took a (new) task: look it up again on the next event. */
const recheckTask = (store, sid) => store.updateSession(sid, { task: null, taskCheckedAt: 0 });

/** The agent saved its own checkpoint (or finished): the auto draft stands down until the branch changes again. */
async function manualCheckpoint(store, sid, st, cwd, kind) {
  const sig = statsSignature(await diffStats(st.root || cwd));
  store.stamp(sid, "checkpoint");
  if (kind === "done") store.updateSession(sid, { checkpointSig: sig, task: null, taskCheckedAt: Date.now() });
  else store.updateSession(sid, { checkpointSig: sig });
}

/* ---------------------------------------------------------------- Stop, PreCompact, SessionEnd */

/** No background work when this session is known to have no task (checked in the last 2 minutes). */
function idle(store, sid) {
  const st = store.loadSession(sid);
  return st.task === null && Date.now() - Number(st.taskCheckedAt ?? 0) < TASK_RECHECK_MS;
}

function stop(input, store) {
  if (input.stop_hook_active) return;
  const message = typeof input.last_assistant_message === "string" ? clip(redactSecrets(input.last_assistant_message), 8000) : "";
  if (message) store.updateSession(input.session_id, { lastMessage: message });
  if (idle(store, input.session_id)) return;
  spawnWorker(store, { kind: "stop", sid: input.session_id, cwd: cwdOf(input), message });
}

async function preCompact(input, store) {
  const sid = input.session_id;
  const st = store.loadSession(sid);
  const root = st.root || cwdOf(input);
  // A local copy of where things stand, in case the summary loses it. Never sent as is.
  // git gets 2 s at most (a huge repo or a slow base-branch lookup must not hold compaction up).
  const files = await Promise.race([diffStats(root), new Promise((r) => setTimeout(() => r(null), 2000))]);
  store.snapshot(sid, { at: new Date().toISOString(), trigger: input.trigger ?? null, task: st.task ?? null, root, touched: store.touched(sid), files, lastMessage: st.lastMessage ?? "" });
  if (!idle(store, sid)) spawnWorker(store, { kind: "precompact", sid, cwd: cwdOf(input) });
}

function sessionEnd(input, store) {
  spawnWorker(store, { kind: "end", sid: input.session_id, cwd: cwdOf(input) });
}

/** Starts the background worker: detached, no console window, output to a log file, never waited for. */
function spawnWorker(store, job) {
  const p = store.writeJob(job);
  const log = store.path("worker.log");
  try {
    if (statSync(log).size > 256 * 1024) rmSync(log, { force: true });
  } catch {
    // new file
  }
  const fd = openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "__worker", p], { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, cwd: store.dir, env });
    child.on("error", () => {});
    child.unref();
  } finally {
    closeSync(fd);
  }
}

async function worker(jobPath, store, auth) {
  const job = store.takeJob(jobPath);
  if (!job || !job.kind) return;
  const { sid, cwd } = job;
  if (job.kind === "refresh") {
    const info = await repoInfo(cwd);
    const root = info?.root ?? cwd;
    const r = await liveBrief(auth, cwd, 15_000, Promise.resolve(info));
    if (r.task && r.brief && !r.brief.paused) {
      store.saveBrief(auth.server, root, keyId(auth), r.brief);
      const st = store.loadSession(sid);
      if (!st.task) store.updateSession(sid, { task: r.task, taskCheckedAt: Date.now() });
    } else if (!r.task && r.repo?.kind === "repo") store.saveBrief(auth.server, root, keyId(auth), r.repo);
    else if (!r.task || r.brief?.paused) store.dropBrief(auth.server, root);
    return;
  }
  const force = job.kind !== "stop";
  await flushProgress(store, auth, sid, cwd, { force }).catch((e) => store.log(`progress: ${e?.message ?? e}`));
  await maybeCheckpoint(store, auth, sid, cwd, job.message || undefined, { force }).catch((e) => store.log(`checkpoint: ${e?.message ?? e}`));
  if (job.kind === "end") store.sweep();
}

/* ---------------------------------------------------------------- entry */

async function main() {
  const event = process.argv[2];
  if (disabled(env)) return;
  const auth = resolveAuth(env);
  if (!auth) return; // not connected: do nothing at all
  const store = new Store(dataDir(env));

  if (event === "__worker") {
    setTimeout(() => process.exit(0), 30_000).unref();
    return worker(process.argv[3], store, auth);
  }
  if (HARD_STOP_MS[event]) setTimeout(() => process.exit(0), HARD_STOP_MS[event]).unref();
  const input = await readStdin();
  switch (event) {
    case "session-start": {
      const context = await sessionStart(input, store, auth);
      if (context) await write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }));
      afterAnswer?.();
      return;
    }
    case "post-tool-use": {
      const out = await postToolUse(input, store, auth);
      if (out) await write(out);
      return;
    }
    case "stop":
      return stop(input, store);
    case "pre-compact":
      return preCompact(input, store);
    case "session-end":
      return sessionEnd(input, store);
    default:
      return;
  }
}

const write = (s) => new Promise((resolve) => process.stdout.write(s, () => resolve()));

main()
  .catch((e) => {
    if (/^(1|true)$/i.test(String(env.JADE_PLUGIN_DEBUG ?? ""))) {
      try {
        new Store(dataDir(env)).log(`${process.argv[2]}: ${e?.stack ?? e}`);
      } catch {
        // nothing
      }
    }
  })
  // Exit now: a request still in flight (SessionStart after its deadline) must not hold the session up.
  .finally(() => process.exit(0));
