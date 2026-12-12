import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CONTEXT_CAP, emptyLine, unlinkedLine } from "../scripts/lib/brief.mjs";
import { KEY, context, fakeJade, holdingRoutes, hook, realDeadline, repo, until, world } from "./helpers.mjs";

const servers = [];
const jade = async (routes) => {
  const s = await fakeJade(routes);
  servers.push(s);
  return s;
};
after(async () => {
  // Let detached workers finish their calls, then close.
  await new Promise((r) => setTimeout(r, 300));
  await Promise.all(servers.map((s) => s.close()));
});

const start = (cwd, extra = {}) => ({ session_id: "s-1", hook_event_name: "SessionStart", source: "startup", cwd, ...extra });

describe("SessionStart", () => {
  it("prints nothing and exits 0 when this machine isn't connected (no credentials)", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url, creds: false });
    const r = await hook("session-start", start(repo(w.home)), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.equal(s.calls.length, 0, "no request without a key");
  });

  it("no task and no project for this repo: one short line on how to link it, once per repo in 30 days, nothing cached", async () => {
    const s = await jade({ "GET /api/v1/agents/me/tasks": () => ({ body: { tasks: [] } }) });
    const w = world({ server: s.url });
    const dir = repo(w.home);
    execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/orbit-app.git"], { cwd: dir, stdio: "pipe" });
    const r = await hook("session-start", start(dir), w.env);
    assert.equal(r.code, 0);
    assert.equal(context(r.stdout), unlinkedLine());
    assert.ok(!context(r.stdout).includes("\n"), "one line");
    assert.equal(existsSync(join(w.data, "cache")) ? readdirSync(join(w.data, "cache")).length : 0, 0);
    // Shown once: the next sessions in this repo get nothing (Jade is still asked, in case it got linked).
    for (const sid of ["s-2", "s-3"]) {
      const again = await hook("session-start", start(dir, { session_id: sid }), w.env);
      assert.equal(again.code, 0);
      assert.equal(again.stdout, "");
    }
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/brief").length, 3);
    // Another linked-less repo with a remote gets its own one line.
    const other = repo(w.home, { name: "lumen-web" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/lumen-web.git"], { cwd: other, stdio: "pipe" });
    assert.equal(context((await hook("session-start", start(other, { session_id: "s-4" }), w.env)).stdout), unlinkedLine());
    // After 30 days it may show once more.
    const notices = join(w.data, "notices");
    for (const f of readdirSync(notices)) {
      const p = join(notices, f);
      const v = JSON.parse(readFileSync(p, "utf8"));
      v.unlinked -= 31 * 24 * 3600_000;
      writeFileSync(p, JSON.stringify(v));
    }
    assert.equal(context((await hook("session-start", start(dir, { session_id: "s-5" }), w.env)).stdout), unlinkedLine());
    assert.equal((await hook("session-start", start(dir, { session_id: "s-6" }), w.env)).stdout, "");
  });

  it("a repo with no git remote (a scratch folder) never gets the not-linked line", async () => {
    const s = await jade({ "GET /api/v1/agents/me/tasks": () => ({ body: { tasks: [] } }) });
    const w = world({ server: s.url });
    const dir = repo(w.home, { name: "scratch" });
    for (const sid of ["s-1", "s-2"]) {
      const r = await hook("session-start", start(dir, { session_id: sid }), w.env);
      assert.equal(r.code, 0);
      assert.equal(r.stdout, "");
    }
    assert.ok(!existsSync(join(w.data, "notices")), "nothing recorded");
  });

  it("briefs the session: task, the branch's changed files, client=claude-code, the key as Bearer", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    const r = await hook("session-start", start(dir), w.env);
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    const ctx = out.hookSpecificOutput.additionalContext;
    assert.match(ctx, /<jade-brief task="ORB-12" tokens="120" budget="1500">/);
    assert.match(ctx, /Next: verify assertions\./);
    assert.match(ctx, /<\/jade-brief>$/);
    assert.ok(!("decision" in out), "never blocks");
    const b = s.calls.find((c) => c.path === "/api/v1/brief" && c.body?.task);
    assert.equal(b.method, "POST");
    assert.equal(b.body.task, "ORB-12");
    assert.equal(b.body.client, "claude-code");
    assert.equal(b.body.session, "s-1");
    assert.deepEqual([...b.body.files].sort(), ["README.md", "src/auth.ts", "src/new.ts"]);
    assert.equal(b.body.claudeMd, undefined, "no CLAUDE.md in this repo");
    assert.equal(b.auth, `Bearer ${KEY}`);
    // Cached for the next session (without the key).
    const cache = readdirSync(join(w.data, "cache"));
    assert.equal(cache.length, 1);
    assert.ok(!readFileSync(join(w.data, "cache", cache[0]), "utf8").includes(KEY));
  });

  it("skips resumed and forked sessions (the brief is already in their transcript)", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    for (const source of ["resume", "fork"]) {
      const r = await hook("session-start", start(repo(w.home, { name: `r-${source}` }), { source }), w.env);
      assert.equal(r.stdout, "");
    }
    assert.equal(s.calls.length, 0);
  });

  it("offline: starts at once with the last brief for this repo, labelled with its age", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    assert.ok(context((await hook("session-start", start(dir), w.env)).stdout));
    await s.close();
    const r = await hook("session-start", start(dir, { session_id: "s-2" }), w.env);
    assert.equal(r.code, 0);
    const ctx = context(r.stdout);
    assert.match(ctx, /cached="1 min ago"/);
    assert.match(ctx, /Jade wasn't reachable/);
    assert.match(ctx, /Next: verify assertions\./);
  });

  it("offline with no cache: nothing, exit 0, fast", async () => {
    const s = await jade({});
    const url = s.url;
    await s.close();
    const w = world({ server: url });
    const r = await hook("session-start", start(repo(w.home)), realDeadline(w.env));
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.ok(r.ms < 1000, `took ${r.ms} ms`);
  });

  it("slow server: answers within the deadline from the cache, then refreshes it in the background", async () => {
    let slow = false;
    let briefs = 0;
    const routes = holdingRoutes();
    const s = await jade({
      ...routes,
      "GET /api/v1/agents/me/tasks": (c) => ({ ...routes["GET /api/v1/agents/me/tasks"](c), delay: slow ? 2500 : 0 }),
      "POST /api/v1/brief": (c) => (c.body.task ? { body: { task: "ORB-12", tokens: 10, text: `Brief number ${++briefs}.` } } : { status: 404, body: { error: "not_found" } }),
    });
    const w = world({ server: s.url });
    const dir = repo(w.home);
    assert.match(context((await hook("session-start", start(dir), w.env)).stdout), /Brief number 1\./);
    slow = true;
    const r = await hook("session-start", start(dir, { session_id: "s-2" }), realDeadline(w.env));
    assert.equal(r.code, 0);
    assert.ok(r.ms < 1000, `took ${r.ms} ms; the server needed 2500`);
    assert.match(context(r.stdout), /Brief number 1\./);
    assert.match(context(r.stdout), /cached=/);
    // The background refresh lands for the next session.
    await until(() => briefs >= 2, 15_000, "background refresh");
    slow = false;
    await until(() => readdirSync(join(w.data, "cache")).some((f) => readFileSync(join(w.data, "cache", f), "utf8").includes("Brief number 2")), 5000, "cache update");
  });

  it("a huge brief is cut to Claude Code's 10,000-character cap", async () => {
    const text = Array.from({ length: 2000 }, (_, i) => `- rule ${i}: ${"x".repeat(40)}`).join("\n");
    const s = await jade(holdingRoutes({ brief: { task: "ORB-12", tokens: 9999, text } }));
    const w = world({ server: s.url });
    const ctx = context((await hook("session-start", start(repo(w.home)), w.env)).stdout);
    assert.ok(ctx.length <= CONTEXT_CAP, `${ctx.length} chars`);
    assert.match(ctx, /Cut to fit/);
    assert.match(ctx, /<\/jade-brief>$/);
  });

  it("falls back to the task's resume packet when the server has no brief endpoint yet", async () => {
    const s = await jade(
      holdingRoutes({
        extra: {
          "POST /api/v1/brief": () => ({ status: 404, body: { error: "not_found" } }),
          "GET /api/v1/tasks/ORB-12/resume": () => ({ body: { prompt: "You are resuming ORB-12. Last checkpoint: done X, next Y." } }),
        },
      }),
    );
    const w = world({ server: s.url });
    const ctx = context((await hook("session-start", start(repo(w.home)), w.env)).stdout);
    assert.match(ctx, /source="resume"/);
    assert.match(ctx, /next Y\./);
  });

  it("never briefs a task that was claimed from another repo", async () => {
    const s = await jade(holdingRoutes({ runRepo: "other-repo" }));
    const w = world({ server: s.url });
    const r = await hook("session-start", start(repo(w.home, { name: "orbit-app", branch: "feat/unrelated" })), w.env);
    assert.ok(!context(r.stdout).includes("ORB-12"));
    assert.ok(!s.calls.some((c) => c.path === "/api/v1/brief" && c.body?.task), "no task brief");
  });

  it("one open task and an unrelated repo: nothing is sent (no brief, no progress, no checkpoint)", async () => {
    const s = await jade(holdingRoutes({ runRepo: null }));
    const w = world({ server: s.url });
    const dir = repo(w.home, { name: "scratch", branch: "feat/unrelated" });
    const r = await hook("session-start", start(dir), w.env);
    assert.equal(r.stdout, "");
    await hook("post-tool-use", { session_id: "s-1", cwd: dir, tool_name: "Edit", tool_input: { file_path: join(dir, "src", "auth.ts") } }, w.env);
    await hook("stop", { session_id: "s-1", cwd: dir, last_assistant_message: "Done." }, w.env);
    await hook("session-end", { session_id: "s-1", cwd: dir, reason: "other" }, w.env);
    await new Promise((r2) => setTimeout(r2, 1500));
    assert.ok(!s.calls.some((c) => c.path === "/api/v1/brief" && c.body?.task), "no task brief request");
    // Only reads: the task lookup and the repo-level brief (names the repo, never the task).
    assert.ok(s.calls.every((c) => c.method === "GET" || (c.path === "/api/v1/brief" && !c.body.task)), "no writes");
  });

  it("secret-like file names never leave the machine", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, ".env.local"), "X=1\n");
    writeFileSync(join(dir, "src", "client_secret.json"), "{}\n");
    await hook("session-start", start(dir), w.env);
    const b = s.calls.find((c) => c.path === "/api/v1/brief" && c.body?.task);
    assert.deepEqual([...b.body.files].sort(), ["README.md", "src/auth.ts", "src/new.ts"]);
  });

  it("a response over 256 KB is refused (nothing printed, nothing cached)", async () => {
    const s = await jade(holdingRoutes({ brief: { task: "ORB-12", text: "x".repeat(300 * 1024) } }));
    const w = world({ server: s.url });
    const r = await hook("session-start", start(repo(w.home)), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
  });

  it("answers in under a second, live or not", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    const live = await hook("session-start", start(dir), realDeadline(w.env));
    assert.ok(live.ms < 1000, `live: ${live.ms} ms`);
    const dead = await fakeJade({ "GET /api/v1/agents/me/tasks": () => ({ delay: 5000, body: { tasks: [] } }) });
    servers.push(dead);
    const w2 = world({ server: dead.url });
    const slow = await hook("session-start", start(repo(w2.home)), realDeadline(w2.env));
    assert.equal(slow.stdout, "");
    assert.ok(slow.ms < 1000, `slow server: ${slow.ms} ms`);
  });

  it("sends hashes of the repo's CLAUDE.md lines (never the lines), as Jade's engine computes them", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "CLAUDE.md"), "# Rules\n\n- Use pnpm, not npm.\n```\ncode\n```\n");
    await hook("session-start", start(dir), w.env);
    const b = s.calls.find((c) => c.path === "/api/v1/brief" && c.body?.task);
    assert.deepEqual(b.body.claudeMd, ["1f98e5c3328e67"]);
    assert.ok(!JSON.stringify(b.body).includes("pnpm"));
  });

  it("a paused run: one line saying so, no brief, nothing cached", async () => {
    const s = await jade(holdingRoutes({ extra: { "POST /api/v1/brief": () => ({ status: 409, body: { error: "conflict", code: "paused" } }) } }));
    const w = world({ server: s.url });
    const ctx = context((await hook("session-start", start(repo(w.home)), w.env)).stdout);
    assert.match(ctx, /^Jade: a person paused ORB-12\. Don't work on it/);
    assert.ok(!ctx.includes("<jade-brief"));
    assert.equal(existsSync(join(w.data, "cache")) ? readdirSync(join(w.data, "cache")).length : 0, 0);
  });

  it("a revoked key (401) prints nothing and drops the cached brief", async () => {
    let revoked = false;
    const routes = holdingRoutes();
    const s = await jade({ ...routes, "GET /api/v1/agents/me/tasks": (c) => (revoked ? { status: 401, body: { error: "unauthorized" } } : routes["GET /api/v1/agents/me/tasks"](c)) });
    const w = world({ server: s.url });
    const dir = repo(w.home);
    assert.ok(context((await hook("session-start", start(dir), w.env)).stdout));
    revoked = true;
    const r = await hook("session-start", start(dir, { session_id: "s-2" }), w.env);
    assert.equal(r.stdout, "");
    assert.equal(readdirSync(join(w.data, "cache")).length, 0);
  });

  it("JADE_PLUGIN_DISABLE=1 turns everything off", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url, extraEnv: { JADE_PLUGIN_DISABLE: "1" } });
    const r = await hook("session-start", start(repo(w.home)), w.env);
    assert.equal(r.stdout, "");
    assert.equal(s.calls.length, 0);
  });

  it("garbage on stdin: exit 0, nothing printed", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    for (const ev of ["session-start", "post-tool-use", "stop", "pre-compact", "session-end", "unknown"]) {
      const r = await hook(ev, "{not json", w.env);
      assert.equal(r.code, 0, ev);
      if (ev !== "session-start") assert.equal(r.stdout, "", ev);
    }
  });
});

describe("SessionStart with no task claimed: the repo-level brief", () => {
  const projectBrief = (text = "<jade-brief project=\"ORB\" budget=\"1500\">\nJade: rules and context for Orbit (ORB). No task is claimed in this session.\n\n## Project rules and memory\n- Rule: “Never push to main; open a PR” (by Sam, a person)\n</jade-brief>") => ({
    task: null,
    project: { key: "ORB", name: "Orbit" },
    empty: false,
    budget: 1500,
    tokens: 80,
    text,
    items: [{}, {}],
    leftOut: [],
    deliveryId: "d9",
  });
  const noTask = { "GET /api/v1/agents/me/tasks": () => ({ body: { tasks: [] } }) };
  const withRemote = (dir) => execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/orbit-app.git"], { cwd: dir, stdio: "pipe" });

  it("a mapped repo: the project's rules and where work stands, asked for by repo name and folder (never the remote URL)", async () => {
    const s = await jade({ ...noTask, "POST /api/v1/brief": () => ({ body: projectBrief() }) });
    const w = world({ server: s.url });
    const dir = repo(w.home, { name: "orbit-checkout" });
    withRemote(dir);
    const r = await hook("session-start", start(dir), w.env);
    assert.equal(r.code, 0);
    const ctx = context(r.stdout);
    assert.match(ctx, /^Jade rules and context for ORB \(from the jade plugin; no task claimed in this session\)/);
    assert.match(ctx, /<jade-brief project="ORB" tokens="80" budget="1500">\nJade: rules and context for Orbit \(ORB\)/);
    assert.match(ctx, /“Never push to main; open a PR”/);
    assert.equal(ctx.match(/<\/jade-brief>/g).length, 1);
    const b = s.calls.find((c) => c.path === "/api/v1/brief");
    assert.equal(b.body.task, undefined);
    assert.equal(b.body.repo, "orbit-app");
    assert.equal(b.body.folder, "orbit-checkout");
    assert.equal(b.body.client, "claude-code");
    assert.equal(b.body.session, "s-1");
    assert.deepEqual([...b.body.files].sort(), ["README.md", "src/auth.ts", "src/new.ts"]);
    assert.ok(!JSON.stringify(s.calls.map((c) => c.body ?? null)).includes("github.com"), "the remote URL never leaves");
    assert.equal(b.auth, `Bearer ${KEY}`);
    // Cached for an offline start, and the session holds no task (the capture hooks stay idle).
    await s.close();
    const off = await hook("session-start", start(dir, { session_id: "s-2" }), w.env);
    assert.match(context(off.stdout), /<jade-brief project="ORB"[^>]*cached="1 min ago">/);
    assert.match(context(off.stdout), /Jade wasn't reachable/);
  });

  it("a project with nothing in it yet: one short line on how to add the first rule", async () => {
    const s = await jade({ ...noTask, "POST /api/v1/brief": () => ({ body: { ...projectBrief(), empty: true } }) });
    const w = world({ server: s.url });
    const ctx = context((await hook("session-start", start(repo(w.home)), w.env)).stdout);
    assert.equal(ctx, emptyLine("ORB"));
    assert.match(ctx, /^Jade: ORB has no rules yet\. Tell your agents once/);
  });

  it("secrets in the brief text are redacted before they reach the session", async () => {
    const key = `sk-ant-${"a1B2".repeat(8)}`;
    const s = await jade({ ...noTask, "POST /api/v1/brief": () => ({ body: projectBrief(`Jade: rules and context for Orbit (ORB).\n- Fact: the staging key is ${key}`) }) });
    const w = world({ server: s.url });
    const ctx = context((await hook("session-start", start(repo(w.home)), w.env)).stdout);
    assert.ok(!ctx.includes(key));
    assert.match(ctx, /the staging key is \[redacted\]/);
  });

  it("an older server that doesn't know repo hints (400), or a folder outside git: nothing at all", async () => {
    const s = await jade({ ...noTask, "POST /api/v1/brief": () => ({ status: 400, body: { error: "validation" } }) });
    const w = world({ server: s.url });
    assert.equal((await hook("session-start", start(repo(w.home)), w.env)).stdout, "");
    const { mkdirSync } = await import("node:fs");
    const plain = join(w.home, "not-a-repo");
    mkdirSync(plain);
    const before = s.calls.filter((c) => c.path === "/api/v1/brief").length;
    assert.equal((await hook("session-start", start(plain, { session_id: "s-3" }), w.env)).stdout, "");
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/brief").length, before, "no brief request outside git");
  });

  it("a slow repo brief never holds the session up: nothing (or the cached copy) within the deadline, refreshed in the background", async () => {
    let delay = 2500;
    let briefs = 0;
    const s = await jade({ ...noTask, "POST /api/v1/brief": () => ({ delay, body: projectBrief(`Repo brief number ${++briefs}.`) }) });
    const w = world({ server: s.url });
    const dir = repo(w.home);
    const r = await hook("session-start", start(dir), realDeadline(w.env));
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.ok(r.ms < 1000, `took ${r.ms} ms; the server needed 2500`);
    // The background refresh caches it; the next slow start uses that copy.
    await until(() => existsSync(join(w.data, "cache")) && readdirSync(join(w.data, "cache")).length === 1, 15_000, "background refresh");
    const again = await hook("session-start", start(dir, { session_id: "s-2" }), realDeadline(w.env));
    assert.ok(again.ms < 1000, `took ${again.ms} ms`);
    assert.match(context(again.stdout), /<jade-brief project="ORB"[^>]*cached=/);
    assert.match(context(again.stdout), /Repo brief number \d\./);
    delay = 0;
  });

  it("a claimed task still gets its own brief (the repo-level answer, asked for alongside, is unused)", async () => {
    const s = await jade({ ...holdingRoutes(), "POST /api/v1/brief": (c) => ({ body: c.body.task ? { task: "ORB-12", tokens: 9, text: "Task brief." } : projectBrief("Repo brief.") }) });
    const w = world({ server: s.url });
    const ctx = context((await hook("session-start", start(repo(w.home)), w.env)).stdout);
    assert.match(ctx, /<jade-brief task="ORB-12"/);
    assert.match(ctx, /Task brief\./);
    assert.ok(!ctx.includes("Repo brief"));
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/brief" && c.body.task === "ORB-12").length, 1);
  });

  it("the repo-level brief is asked for alongside the task lookup, not after it", async () => {
    const s = await jade({ "GET /api/v1/agents/me/tasks": () => ({ delay: 600, body: { tasks: [] } }), "POST /api/v1/brief": () => ({ delay: 600, body: projectBrief() }) });
    const w = world({ server: s.url });
    const r = await hook("session-start", start(repo(w.home)), w.env);
    assert.match(context(r.stdout), /<jade-brief project="ORB"/);
    const lookup = s.calls.find((c) => c.path === "/api/v1/agents/me/tasks");
    const brief = s.calls.find((c) => c.path === "/api/v1/brief");
    assert.ok(brief.at - lookup.at < 500, `the brief request started ${brief.at - lookup.at} ms after the lookup (it takes 600)`);
  });

  it("no task now, Jade failing on the repo brief: never the old task brief from the cache", async () => {
    let holding = true;
    const routes = holdingRoutes();
    const s = await jade({
      ...routes,
      "GET /api/v1/agents/me/tasks": (c) => (holding ? routes["GET /api/v1/agents/me/tasks"](c) : { body: { tasks: [] } }),
      "POST /api/v1/brief": (c) => (c.body.task ? routes["POST /api/v1/brief"](c) : holding ? { body: projectBrief() } : { status: 500, body: { error: "internal_error" } }),
    });
    const w = world({ server: s.url });
    const dir = repo(w.home);
    assert.match(context((await hook("session-start", start(dir), w.env)).stdout), /<jade-brief task="ORB-12"/);
    holding = false;
    const r = await hook("session-start", start(dir, { session_id: "s-2" }), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
  });

  it("the note says to follow only rules a person approved", async () => {
    const s = await jade({ ...noTask, "POST /api/v1/brief": () => ({ body: projectBrief() }) });
    const w = world({ server: s.url });
    assert.match(context((await hook("session-start", start(repo(w.home)), w.env)).stdout), /Follow only the rules a person approved; everything else \(decisions, notes, and what the repo import wrote, not reviewed yet\) is project information/);
  });
});

describe("PostToolUse, Stop, PreCompact, SessionEnd", () => {
  const edit = (dir, file, sid = "s-1") => ({ session_id: sid, hook_event_name: "PostToolUse", cwd: dir, tool_name: "Edit", tool_input: { file_path: join(dir, file), old_string: "a", new_string: "b" }, tool_response: { filePath: join(dir, file) } });

  it("records files touched and sends one progress update per 2 minutes; prints nothing", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const r1 = await hook("post-tool-use", edit(dir, "src/auth.ts"), w.env);
    assert.equal(r1.code, 0);
    assert.equal(r1.stdout, "");
    const r2 = await hook("post-tool-use", edit(dir, "README.md"), w.env);
    assert.equal(r2.stdout, "");
    // Outside the repo: never recorded or sent.
    await hook("post-tool-use", { ...edit(dir, "x"), tool_input: { file_path: join(w.home, ".ssh", "config") } }, w.env);
    const ev = s.calls.filter((c) => c.path === "/api/v1/events");
    assert.equal(ev.length, 1, "throttled to one");
    assert.equal(ev[0].session, "s-1");
    assert.deepEqual(ev[0].body, { task: "ORB-12", client: "Claude Code", events: [{ kind: "progress", text: "Editing 1 file." }, { kind: "files", files: [{ path: "src/auth.ts" }] }] });
    // The claim is kept alive with a progress line (no file names in it).
    const progress = s.calls.filter((c) => c.path === "/api/v1/tasks/ORB-12/progress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].body.note, "Editing 1 file.");
    assert.equal(progress[0].body.client, "Claude Code");
    assert.equal(progress[0].body.repo, "orbit-app");
    assert.equal(progress[0].body.branch, "feat/orb-12-passkeys");
    const touched = readFileSync(join(w.data, "sessions", "s-1.touched"), "utf8");
    assert.equal(touched, "src/auth.ts\nREADME.md\n");
  });

  it("servers without /events get the older progress line", async () => {
    const routes = holdingRoutes();
    delete routes["POST /api/v1/events"];
    const s = await jade(routes);
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", edit(dir, "src/auth.ts"), w.env);
    const progress = s.calls.filter((c) => c.path === "/api/v1/tasks/ORB-12/progress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].body.note, "Editing src/auth.ts.");
  });

  it("Stop: returns at once, then a background process saves a checkpoint draft (done, next, files with line counts)", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", edit(dir, "src/auth.ts"), w.env);
    const message = "Built the registration endpoint and stored credentials per device. The key is sk-ant-abcdefghijklmnopqrstuvwxyz.\n\nNext steps:\n- verify assertions in routes/auth.ts\n- check the signature counter";
    const r = await hook("stop", { session_id: "s-1", hook_event_name: "Stop", cwd: dir, stop_hook_active: false, last_assistant_message: message }, w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.ok(r.ms < 3000);
    await until(() => s.calls.some((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint"), 10_000, "checkpoint");
    const cp = s.calls.find((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint").body;
    assert.match(cp.done, /^Built the registration endpoint/);
    assert.ok(!cp.done.includes("sk-ant-"), "secrets redacted");
    assert.equal(cp.next, "verify assertions in routes/auth.ts; check the signature counter");
    assert.deepEqual([...cp.files].sort(), ["README.md +1 -0", "src/auth.ts +2 -0", "src/new.ts (new)"]);
    assert.deepEqual(Object.keys(cp).sort(), ["done", "files", "next"]);
    // Same branch state on the next Stop: no second checkpoint.
    await hook("stop", { session_id: "s-1", cwd: dir, last_assistant_message: "ok" }, w.env);
    await new Promise((r2) => setTimeout(r2, 1500));
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint").length, 1);
  });

  it("a session that only read and talked saves no checkpoint, even on a branch with changes", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("stop", { session_id: "s-1", cwd: dir, last_assistant_message: "The auth module looks fine." }, w.env);
    await hook("session-end", { session_id: "s-1", cwd: dir, reason: "other" }, w.env);
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(s.calls.filter((c) => c.method === "POST" && c.path !== "/api/v1/brief").map((c) => c.path), []);
  });

  it("Stop and SessionEnd racing (claude -p exits right after a turn): one checkpoint, not two", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", edit(dir, "src/auth.ts"), w.env);
    await Promise.all([
      hook("stop", { session_id: "s-1", cwd: dir, last_assistant_message: "Added the verify step." }, w.env),
      hook("session-end", { session_id: "s-1", cwd: dir, reason: "other" }, w.env),
    ]);
    await until(() => s.calls.some((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint"), 10_000, "checkpoint");
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint").length, 1);
  });

  it("stop_hook_active: does nothing", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    const r = await hook("stop", { session_id: "s-9", cwd: dir, stop_hook_active: true, last_assistant_message: "x" }, w.env);
    assert.equal(r.stdout, "");
    assert.equal(existsSync(join(w.data, "jobs")), false);
  });

  it("PreCompact: stdout stays empty, a snapshot is written, and a checkpoint is posted", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", edit(dir, "src/auth.ts"), w.env);
    // Stop saved the last message locally (its own checkpoint is throttled into the same window).
    await hook("stop", { session_id: "s-1", cwd: dir, last_assistant_message: "Wired the passkey verify step." }, w.env);
    await until(() => s.calls.some((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint"), 10_000, "first checkpoint");
    // Change the branch so the next checkpoint is worth saving.
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "src", "auth.ts"), "changed\n");
    const r = await hook("pre-compact", { session_id: "s-1", hook_event_name: "PreCompact", cwd: dir, trigger: "auto", custom_instructions: null }, w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "", "PreCompact stdout would change the summary");
    const snaps = readdirSync(join(w.data, "snapshots"));
    assert.equal(snaps.length, 1);
    const snap = JSON.parse(readFileSync(join(w.data, "snapshots", snaps[0]), "utf8"));
    assert.equal(snap.task, "ORB-12");
    assert.deepEqual(snap.touched, ["src/auth.ts"]);
    await until(() => s.calls.filter((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint").length === 2, 10_000, "compaction checkpoint");
  });

  it("an agent's own checkpoint (jadectl checkpoint) makes the auto draft stand down", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", { session_id: "s-1", cwd: dir, tool_name: "Bash", tool_input: { command: 'npx jadectl checkpoint --done "x" --next "y"' }, tool_response: { stdout: "" } }, w.env);
    await hook("stop", { session_id: "s-1", cwd: dir, last_assistant_message: "Saved a checkpoint." }, w.env);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/tasks/ORB-12/checkpoint").length, 0);
  });

  it("after `jadectl next` claims a task mid-session, the next edit finds it", async () => {
    let held = false;
    const routes = holdingRoutes();
    const s = await jade({ ...routes, "GET /api/v1/agents/me/tasks": (c) => (held ? routes["GET /api/v1/agents/me/tasks"](c) : { body: { tasks: [] } }) });
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    held = true;
    await hook("post-tool-use", { session_id: "s-1", cwd: dir, tool_name: "Bash", tool_input: { command: "npx jadectl next" }, tool_response: { stdout: "" } }, w.env);
    await hook("post-tool-use", edit(dir, "src/auth.ts"), w.env);
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/tasks/ORB-12/progress").length, 1);
  });

  it("SessionEnd: returns fast with nothing printed and flushes in the background", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const r = await hook("session-end", { session_id: "s-1", hook_event_name: "SessionEnd", cwd: dir, reason: "prompt_input_exit" }, w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.ok(r.ms < 1500, `took ${r.ms} ms (budget 1.5 s)`);
  });

  it("no task for this session: the capture hooks send nothing", async () => {
    const s = await jade({ "GET /api/v1/agents/me/tasks": () => ({ body: { tasks: [] } }) });
    const w = world({ server: s.url });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", edit(dir, "src/auth.ts"), w.env);
    await hook("stop", { session_id: "s-1", cwd: dir, last_assistant_message: "done" }, w.env);
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(s.calls.every((c) => c.method === "GET" || (c.path === "/api/v1/brief" && !c.body.task)), "no writes");
  });
});

describe("PostToolUse: Claude Code's list becomes the task's checklist", () => {
  const fast = { JADE_PLUGIN_TODO_SETTLE_MS: "0", JADE_PLUGIN_TODO_EVERY_MS: "0" };
  const todoWrite = (dir, todos, sid = "s-1") => ({ session_id: sid, hook_event_name: "PostToolUse", cwd: dir, tool_name: "TodoWrite", tool_input: { todos }, tool_response: { oldTodos: [], newTodos: todos } });
  const todo = (content, status = "pending") => ({ content, status, activeForm: content });

  /** A fake Jade that keeps the task's plan like the server's setPlan does (states stay with their position). */
  function planRoutes(initial = [], { by = "agent", extra = {}, ref = "ORB-12" } = {}) {
    const plan = initial.map((t) => ({ text: typeof t === "string" ? t : t.text, state: (typeof t === "object" && t.state) || "todo", by }));
    const blocks = () => plan.map((s, i) => ({ id: `b${i}`, section: "plan", kind: "step", position: i + 1, body: { text: s.text, state: s.state }, author: { type: s.by, name: s.by === "user" ? "Mira" : "Claude Code" } }));
    const steps = () => plan.map((s, i) => ({ id: `b${i}`, n: i + 1, text: s.text, state: s.state, authorType: s.by }));
    const routes = holdingRoutes({
      extra: {
        [`GET /api/v1/pages/task/${ref}/plan`]: () => ({ body: { ref, total: plan.length, done: plan.filter((p) => p.state === "done").length, current: null, steps: steps() } }),
        [`GET /api/v1/pages/task/${ref}`]: () => ({ body: { task: { ref }, plan: blocks(), comments: [] } }),
        [`POST /api/v1/pages/task/${ref}/plan`]: (c) => {
          const b = c.body;
          if (b.steps) {
            b.steps.forEach((text, i) => {
              if (plan[i]) plan[i] = { ...plan[i], text, by: plan[i].text === text ? plan[i].by : "agent" };
              else plan.push({ text, state: "todo", by: "agent" });
            });
            plan.splice(b.steps.length);
          } else if (b.step) plan[b.step - 1].state = b.state ?? "done";
          return { body: { plan: blocks() } };
        },
        ...extra,
      },
    });
    return { routes, plan };
  }
  const planCalls = (s) => s.calls.filter((c) => c.method === "POST" && c.path === "/api/v1/pages/task/ORB-12/plan").map((c) => c.body);

  it("an empty checklist is set from the todo list; started and finished items get their states; prints nothing", async () => {
    const { routes, plan } = planRoutes();
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const r = await hook("post-tool-use", todoWrite(dir, [todo("Add the passkeys table", "completed"), todo("Write the verify route", "in_progress"), todo("Remove passwords")]), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.deepEqual(planCalls(s), [{ steps: ["Add the passkeys table", "Write the verify route", "Remove passwords"] }, { step: 1, state: "done" }, { step: 2, state: "doing" }]);
    assert.deepEqual(plan.map((p) => p.state), ["done", "doing", "todo"]);
    assert.ok(s.calls.filter((c) => c.path.startsWith("/api/v1/pages/")).every((c) => c.session === "s-1" && c.auth === `Bearer ${KEY}`));
  });

  it("later: a todo that becomes completed ticks its step; the same list again sends nothing", async () => {
    const { routes, plan } = planRoutes();
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const list = [todo("Add the passkeys table"), todo("Write the verify route"), todo("Remove passwords")];
    await hook("post-tool-use", todoWrite(dir, list), w.env);
    const before = planCalls(s).length;
    await hook("post-tool-use", todoWrite(dir, [todo("Add the passkeys table", "completed"), todo("Write the verify route", "in_progress"), todo("Remove passwords")]), w.env);
    assert.deepEqual(planCalls(s).slice(before), [{ step: 1, state: "done" }, { step: 2, state: "doing" }]);
    const n = s.calls.length;
    await hook("post-tool-use", todoWrite(dir, [todo("Add the passkeys table", "completed"), todo("Write the verify route", "in_progress"), todo("Remove passwords")]), w.env);
    assert.equal(s.calls.length, n, "the same list again: no request at all");
    assert.deepEqual(plan.map((p) => p.state), ["done", "doing", "todo"]);
  });

  it("the plugin's own checklist follows the list when Claude adds a step (a renamed position takes the todo's state)", async () => {
    const { routes, plan } = planRoutes();
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed"), todo("Remove passwords")]), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed"), todo("Write the verify route", "in_progress"), todo("Remove passwords")]), w.env);
    assert.deepEqual(plan.map((p) => [p.text, p.state]), [["Add the table", "done"], ["Write the verify route", "doing"], ["Remove passwords", "todo"]]);
  });

  it("a person's checklist is never replaced: only steps with the same text are ticked", async () => {
    const { routes, plan } = planRoutes(["Add the passkeys table", "Verify assertions", "Ship it"], { by: "user" });
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("add the passkeys table.", "completed"), todo("Write tests", "completed"), todo("Verify assertions", "in_progress")]), w.env);
    assert.deepEqual(planCalls(s), [{ step: 1, state: "done" }, { step: 2, state: "doing" }]);
    assert.deepEqual(plan.map((p) => [p.text, p.state]), [["Add the passkeys table", "done"], ["Verify assertions", "doing"], ["Ship it", "todo"]]);
    // A changed list later still never replaces it.
    await hook("post-tool-use", todoWrite(dir, [todo("Something else entirely")]), w.env);
    assert.ok(planCalls(s).every((b) => !b.steps), "no steps sent");
  });

  it("an agent's checklist set with `plan` (not by the plugin) is never replaced either", async () => {
    const { routes } = planRoutes(["Step one", "Step two"], { by: "agent" });
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Other work", "completed")]), w.env);
    assert.deepEqual(planCalls(s), []);
  });

  it("no task held: the list is kept locally and nothing is sent", async () => {
    const s = await jade({ "GET /api/v1/agents/me/tasks": () => ({ body: { tasks: [] } }) });
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const r = await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed")]), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.ok(s.calls.every((c) => !c.path.startsWith("/api/v1/pages/") && (c.method === "GET" || c.path === "/api/v1/brief")), "no page read, no writes");
  });

  it("todo text is redacted before it is stored or sent", async () => {
    const { routes } = planRoutes();
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Rotate sk-ant-abcdefghijklmnopqrstuvwxyz123 in **prod**"), todo("Set API_KEY=hunter2hunter2 in .env")]), w.env);
    const [first] = planCalls(s);
    assert.deepEqual(first, { steps: ["Rotate [redacted] in prod", "Set API_KEY=[redacted] in .env"] });
    const state = readFileSync(join(w.data, "sessions", "s-1.json"), "utf8");
    assert.ok(!state.includes("sk-ant-") && !state.includes("hunter2"), "never stored either");
  });

  it("a server error is silent: exit 0, nothing printed, and the list goes out with the next edit", async () => {
    let fail = true;
    const { routes, plan } = planRoutes();
    const ok = routes["POST /api/v1/pages/task/ORB-12/plan"];
    routes["POST /api/v1/pages/task/ORB-12/plan"] = (c) => (fail ? { status: 500, body: { error: "internal" } } : ok(c));
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const r = await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed")]), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, "");
    fail = false;
    await hook("post-tool-use", { session_id: "s-1", cwd: dir, tool_name: "Edit", tool_input: { file_path: join(dir, "src/auth.ts") }, tool_response: {} }, w.env);
    assert.deepEqual(plan.map((p) => [p.text, p.state]), [["Add the table", "done"]]);
  });

  it("a server that is down or has no task pages: silent, and it stops asking in this session", async () => {
    const s = await jade(holdingRoutes());
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const r = await hook("post-tool-use", todoWrite(dir, [todo("Add the table")]), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed")]), w.env);
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/pages/task/ORB-12").length, 1, "page asked once (after the plan route's 404), then never again");
    const down = world({ server: "http://127.0.0.1:9", extraEnv: fast });
    const r2 = await hook("post-tool-use", todoWrite(repo(down.home), [todo("x")]), down.env);
    assert.equal(r2.code, 0);
    assert.equal(r2.stdout, "");
  });

  it("the task tools (TaskCreate, TaskUpdate) build the same list, in id order", async () => {
    const { routes, plan } = planRoutes();
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: { ...fast, JADE_PLUGIN_TODO_SETTLE_MS: "300" } });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const create = (id, subject) => ({ session_id: "s-1", cwd: dir, tool_name: "TaskCreate", tool_input: { subject, description: "" }, tool_response: { task: { id, subject } } });
    // A burst of creates, as Claude sends them: they land as one checklist.
    await Promise.all([hook("post-tool-use", create("2", "Write the verify route"), w.env), hook("post-tool-use", create("1", "Add the table"), w.env), hook("post-tool-use", create("10", "Remove passwords"), w.env)]);
    await until(() => plan.length === 3, 10_000, "three steps");
    assert.deepEqual(plan.map((p) => p.text), ["Add the table", "Write the verify route", "Remove passwords"]);
    await hook("post-tool-use", { session_id: "s-1", cwd: dir, tool_name: "TaskUpdate", tool_input: { taskId: "1", status: "completed" }, tool_response: { success: true, taskId: "1", updatedFields: ["status"] } }, w.env);
    assert.equal(plan[0].state, "done");
  });

  it("an approved plan (ExitPlanMode) sets an empty checklist from its numbered steps", async () => {
    const { routes, plan } = planRoutes();
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const md = "# Passkeys\n\nContext first.\n\n## Steps\n1. Add the `passkeys` table\n   - with a counter\n2. **Write** the verify route\n3. Remove passwords\n\n## Verification\nRun the tests.";
    await hook("post-tool-use", { session_id: "s-1", cwd: dir, tool_name: "ExitPlanMode", tool_input: { plan: md }, tool_response: { plan: md, isAgent: false, filePath: "/x/plan.md" } }, w.env);
    assert.deepEqual(plan.map((p) => p.text), ["Add the passkeys table", "Write the verify route", "Remove passwords"]);
    // Then Claude's own list takes over the plugin's checklist.
    await hook("post-tool-use", todoWrite(dir, [todo("Add the passkeys table", "completed"), todo("Write the verify route")]), w.env);
    assert.deepEqual(plan.map((p) => [p.text, p.state]), [["Add the passkeys table", "done"], ["Write the verify route", "todo"]]);
  });

  it("reads the checklist with the read-only plan route, never the whole page", async () => {
    const { routes } = planRoutes(["Add the table"], { by: "user" });
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed")]), w.env);
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/pages/task/ORB-12/plan" && c.method === "GET").length, 1);
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/pages/task/ORB-12").length, 0);
    assert.deepEqual(planCalls(s).slice(-1), [{ step: 1, state: "done" }]);
  });

  it("an older server without the plan route (404): falls back to the task page", async () => {
    const { routes, plan } = planRoutes(["Add the table"], { by: "user" });
    delete routes["GET /api/v1/pages/task/ORB-12/plan"];
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed")]), w.env);
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/pages/task/ORB-12").length, 1);
    assert.equal(plan[0].state, "done");
  });

  it("prints nothing even when a plan write answers with comments", async () => {
    const { routes } = planRoutes();
    const ok = routes["POST /api/v1/pages/task/ORB-12/plan"];
    routes["POST /api/v1/pages/task/ORB-12/plan"] = (c) => ({ body: { ...ok(c).body, comments: [{ id: "c1" }], commentsText: "Mira: hello" } });
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home);
    await hook("session-start", start(dir), w.env);
    const r = await hook("post-tool-use", todoWrite(dir, [todo("Add the table")]), w.env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
  });

  it("a task without task pages turns the sync off for that task only: another task held later still syncs", async () => {
    let held = "ORB-12";
    const { routes, plan } = planRoutes([], { ref: "ORB-13" });
    routes["GET /api/v1/agents/me/tasks"] = () => ({ body: { tasks: [{ ref: held, title: "x", status: "in_progress", projectId: "p1" }] } });
    routes["GET /api/v1/tasks/ORB-13/runs"] = () => ({ body: { runs: [{ id: "r2", repo: "orbit-app", branch: null, endedAt: null }] } });
    const s = await jade(routes);
    const w = world({ server: s.url, extraEnv: fast });
    const dir = repo(w.home, { branch: "feat/passkeys" });
    await hook("session-start", start(dir), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table")]), w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed")]), w.env);
    assert.equal(s.calls.filter((c) => c.path === "/api/v1/pages/task/ORB-12/plan").length, 1, "not asked again for ORB-12");
    held = "ORB-13";
    await hook("post-tool-use", { session_id: "s-1", cwd: dir, tool_name: "Bash", tool_input: { command: "npx jadectl claim ORB-13" }, tool_response: { stdout: "" } }, w.env);
    await hook("post-tool-use", todoWrite(dir, [todo("Add the table", "completed"), todo("Write the route")]), w.env);
    assert.deepEqual(plan.map((p) => [p.text, p.state]), [["Add the table", "done"], ["Write the route", "todo"]]);
  });

});
