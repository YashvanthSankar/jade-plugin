import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const HOOK = join(ROOT, "scripts", "hook.mjs");
export const HEADERS = join(ROOT, "scripts", "mcp-headers.mjs");
export const KEY = `jade_live_aaaaaaaaaaaaaaaa_${"A".repeat(43)}`;

/**
 * A fake Jade server on 127.0.0.1. `routes` maps "METHOD /path" (path without the query) to a handler returning
 * { status?, body?, delay? }. Every call is recorded with its query, body and Authorization header.
 */
export async function fakeJade(routes = {}) {
  const calls = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const u = new URL(req.url, "http://x");
      const c = { at: Date.now(), method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization ?? null, session: req.headers["x-jade-session"] ?? null, body: raw ? JSON.parse(raw) : undefined };
      calls.push(c);
      const h = routes[`${req.method} ${u.pathname}`];
      const r = h ? h(c) : { status: 404, body: { error: "not_found" } };
      if (r.delay) await new Promise((ok) => setTimeout(ok, r.delay));
      if (res.destroyed) return;
      res.writeHead(r.status ?? 200, { "content-type": "application/json" });
      res.end(r.body === undefined ? "" : JSON.stringify(r.body));
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    close: () =>
      new Promise((ok) => {
        server.closeAllConnections?.();
        server.close(() => ok());
      }),
  };
}

/** A temp home with jadectl's credentials (or none), a plugin data folder, and the env a hook would get. */
export function world({ server, creds = true, extraEnv = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), "jade-plugin-test-"));
  const config = join(home, ".config");
  const data = join(home, "data");
  mkdirSync(data, { recursive: true });
  if (creds && server) {
    mkdirSync(join(config, "jadectl"), { recursive: true });
    const body = typeof creds === "object" ? creds : { version: 1, default: server, servers: { [server]: { workspace: "Acme", keys: { "claude-code": { key: KEY, name: "Claude Code on test" } } } } };
    writeFileSync(join(config, "jadectl", "credentials.json"), JSON.stringify(body));
  }
  // A generous deadline by default, so a busy CI machine still gets live briefs; timing tests use the real one.
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config, CLAUDE_PLUGIN_DATA: data, JADE_PLUGIN_DEADLINE_MS: "3000", ...extraEnv };
  for (const k of ["JADE_KEY", "JADE_SERVER", "JADE_PLUGIN_DISABLE", "JADE_BRIEF_BUDGET", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_MCP_SERVER_URL"]) if (!(k in extraEnv)) delete env[k];
  return { home, config, data, env };
}

/** Runs a script with JSON on stdin; resolves { code, stdout, stderr, ms }. */
export function run(script, args, input, env, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out: ${script} ${args.join(" ")}`));
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - t0 });
    });
    child.stdin.end(input === undefined ? "" : typeof input === "string" ? input : JSON.stringify(input));
  });
}

export const hook = (event, input, env) => run(HOOK, [event], input, env);

/** A git repo on a feature branch with one committed and one uncommitted change. */
export function repo(home, { name = "orbit-app", branch = "feat/orb-12-passkeys" } = {}) {
  const dir = join(home, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  const g = (...a) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "pipe" });
  g("init", "-q");
  g("checkout", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "hello\n");
  g("add", ".");
  g("commit", "-q", "-m", "init");
  g("checkout", "-q", "-b", branch);
  writeFileSync(join(dir, "src", "auth.ts"), "export const a = 1;\nexport const b = 2;\n");
  g("add", ".");
  g("commit", "-q", "-m", "auth");
  writeFileSync(join(dir, "README.md"), "hello\nworld\n");
  writeFileSync(join(dir, "src", "new.ts"), "x\n");
  return dir;
}

/** Waits until `pred()` is true (polling), or fails after `ms`. */
export async function until(pred, ms = 10_000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Routes for a key that holds ORB-12, claimed from orbit-app. */
export function holdingRoutes({ brief, runRepo = "orbit-app", extra = {} } = {}) {
  return {
    "GET /api/v1/agents/me/tasks": () => ({ body: { tasks: [{ ref: "ORB-12", title: "Move sign-in to passkeys", status: "in_progress", projectId: "p1" }] } }),
    "GET /api/v1/tasks/ORB-12/runs": () => ({ body: { runs: [{ id: "r1", repo: runRepo, branch: runRepo ? "feat/orb-12-passkeys" : null, endedAt: null }] } }),
    "GET /api/v1/projects": () => ({ body: { projects: [{ id: "p1", key: "ORB", name: "Orbit" }] } }),
    "POST /api/v1/brief": () => ({ body: brief ?? { task: "ORB-12", budget: 1500, tokens: 120, text: "Done: registration endpoint.\nNext: verify assertions.", items: [{}, {}], leftOut: [], deliveryId: "d1" } }),
    "POST /api/v1/tasks/ORB-12/progress": () => ({ body: { run: { id: "r1" } } }),
    "POST /api/v1/events": () => ({ status: 201, body: { accepted: 1 } }),
    "POST /api/v1/tasks/ORB-12/checkpoint": () => ({ status: 201, body: { checkpoint: { id: "n1" } } }),
    ...extra,
  };
}

/** The env with the plugin's real SessionStart deadline. */
export const realDeadline = (env) => ({ ...env, JADE_PLUGIN_DEADLINE_MS: "" });

export const context = (stdout) => (stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : "");
