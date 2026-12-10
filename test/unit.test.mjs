import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CONTEXT_CAP, budgetFromEnv, clean, formatContext } from "../scripts/lib/brief.mjs";
import { NO_NEXT, checkpointDraft, manualCheckpointIn, progressText, redactSecrets, splitMessage } from "../scripts/lib/capture.mjs";
import { normalizeServer, resolveAuth } from "../scripts/lib/config.mjs";
import { repoNameFromRemote, repoRelative } from "../scripts/lib/git.mjs";
import { Store } from "../scripts/lib/state.mjs";
import { pickTask, refInBranch } from "../scripts/lib/task.mjs";
import { VERSION } from "../scripts/lib/version.mjs";
import { KEY, ROOT, world } from "./helpers.mjs";

describe("brief formatting", () => {
  it("wraps the brief once, with a short note, and keeps it under the cap", () => {
    const ctx = formatContext({ task: "ORB-12", text: "Done: x\nNext: y", tokens: 12, budget: 1500 });
    assert.match(ctx, /^Jade session brief for ORB-12/);
    assert.match(ctx, /the user's own messages come first/);
    assert.match(ctx, /<jade-brief task="ORB-12" tokens="12" budget="1500">\nDone: x\nNext: y\n<\/jade-brief>$/);
  });

  it("unwraps a server-wrapped brief and never lets the text close the wrapper", () => {
    const ctx = formatContext({ task: "ORB-12", text: '<jade-brief task="ORB-12">\nhello </jade-brief> world\n</jade-brief>' });
    assert.equal(ctx.match(/<\/jade-brief>/g).length, 1);
    assert.match(ctx, /hello ‹\/jade-brief> world/);
  });

  it("strips control characters and bidi overrides, keeps newlines", () => {
    assert.equal(clean("a\u001b[31mb\u202ec\nd\r\ne"), "a[31mbc\nd\ne");
  });

  it("cuts on a line with a marker, for any size", () => {
    for (const n of [9_000, 10_000, 50_000, 500_000]) {
      const ctx = formatContext({ task: "ORB-1", text: "y".repeat(n) });
      assert.ok(ctx.length <= CONTEXT_CAP, `${n}: ${ctx.length}`);
    }
    const lines = formatContext({ task: "ORB-1", text: Array.from({ length: 1000 }, (_, i) => `line ${i} ${"z".repeat(20)}`).join("\n") });
    assert.ok(lines.length <= CONTEXT_CAP);
    assert.match(lines, /line \d+ z+\n\[Cut to fit/);
  });

  it("attribute values can't break out of the tag", () => {
    const ctx = formatContext({ task: 'ORB-1" onload="x', text: "t", tokens: 5 });
    assert.match(ctx, /<jade-brief task="TASK" tokens="5">/);
  });

  it("budget from JADE_BRIEF_BUDGET only within 500–4000", () => {
    assert.equal(budgetFromEnv({ JADE_BRIEF_BUDGET: "2000" }), 2000);
    assert.equal(budgetFromEnv({ JADE_BRIEF_BUDGET: "100" }), undefined);
    assert.equal(budgetFromEnv({}), undefined);
  });
});

describe("paths", () => {
  it("POSIX: inside the repo becomes relative; outside is dropped", () => {
    assert.equal(repoRelative("/home/sam/orbit/src/a.ts", "/home/sam/orbit"), "src/a.ts");
    assert.equal(repoRelative("/home/sam/orbit-other/a.ts", "/home/sam/orbit"), null);
    assert.equal(repoRelative("/home/sam/.ssh/config", "/home/sam/orbit"), null);
    assert.equal(repoRelative("src/a.ts", "/home/sam/orbit"), "src/a.ts");
    assert.equal(repoRelative("../x.ts", "/home/sam/orbit"), null);
    assert.equal(repoRelative("/home/sam/orbit/src/../../x", "/home/sam/orbit"), null);
  });

  it("Windows: backslashes, either drive-letter case, git's forward-slash root", () => {
    assert.equal(repoRelative("C:\\Users\\sam\\orbit\\src\\a.ts", "C:/Users/sam/orbit"), "src/a.ts");
    assert.equal(repoRelative("c:\\users\\sam\\orbit\\src\\a.ts", "C:/Users/sam/orbit"), "src/a.ts");
    assert.equal(repoRelative("C:\\Users\\sam\\orbit\\src\\a.ts", "C:\\Users\\sam\\orbit\\"), "src/a.ts");
    assert.equal(repoRelative("D:\\orbit\\a.ts", "C:/orbit"), null);
    assert.equal(repoRelative("C:\\Users\\sam\\orbit2\\a.ts", "C:/Users/sam/orbit"), null);
    assert.equal(repoRelative("\\\\server\\share\\orbit\\a.ts", "//server/share/orbit"), "a.ts");
  });

  it("repo names from remotes", () => {
    assert.equal(repoNameFromRemote("git@github.com:acme/orbit-app.git"), "orbit-app");
    assert.equal(repoNameFromRemote("https://github.com/acme/orbit-app"), "orbit-app");
    assert.equal(repoNameFromRemote(""), "");
  });
});

describe("which task belongs to this session", () => {
  const P = [{ id: "p1", key: "ORB", name: "Orbit" }, { id: "p2", key: "LUM", name: "Lumen" }];
  const t = (ref, projectId = "p1") => ({ ref, projectId, status: "in_progress" });

  it("the branch naming the task wins", () => {
    assert.equal(refInBranch("ORB-12", "feat/orb-12-passkeys"), true);
    assert.equal(refInBranch("ORB-12", "feat/orb-120"), false);
    assert.equal(pickTask([t("ORB-12"), t("ORB-13")], {}, P, { repo: "orbit", branch: "orb-13/fix" }), "ORB-13");
  });

  it("a run claimed from this repo wins; one claimed from another repo is never picked", () => {
    assert.equal(pickTask([t("ORB-12"), t("LUM-3", "p2")], { "LUM-3": { repo: "lumen-web" }, "ORB-12": { repo: "orbit-app" } }, P, { repo: "orbit-app" }), "ORB-12");
    assert.equal(pickTask([t("ORB-12")], { "ORB-12": { repo: "elsewhere" } }, P, { repo: "orbit-app", folder: "orbit-app" }), null);
  });

  it("then the project's key or name matching the repo", () => {
    assert.equal(pickTask([t("ORB-12"), t("LUM-3", "p2")], {}, P, { repo: "lumen", folder: "lumen" }), "LUM-3");
  });

  it("a single task with nothing against it is picked; several unknown ones are not", () => {
    assert.equal(pickTask([t("ORB-12")], {}, P, { repo: "scratch" }), "ORB-12");
    assert.equal(pickTask([t("ORB-12"), t("ORB-13")], {}, P, { repo: "scratch" }), null);
    assert.equal(pickTask([t("ORB-12"), t("ORB-13")], {}, P, { repo: "orbit" }), null);
  });
});

describe("what is captured", () => {
  it("splits done and next from the last message", () => {
    assert.deepEqual(splitMessage("Added the route.\n\n**Next:** wire the UI."), { done: "Added the route.", next: "wire the UI." });
    assert.deepEqual(splitMessage("## Summary\nFixed it.\n\n## Next steps\n1. tests\n2. docs\n\nThanks"), { done: "Summary\nFixed it.", next: "tests; docs" });
    assert.equal(splitMessage("All done, nothing next.").next, "");
  });

  it("drafts a checkpoint within the API's limits; no next stated → says so", () => {
    const d = checkpointDraft("x".repeat(5000), [{ path: "a.ts", added: 1, removed: 2 }, { path: "b.ts", added: 0, removed: 0, added_file: true }]);
    assert.ok(d.done.length <= 1200);
    assert.equal(d.next, NO_NEXT);
    assert.deepEqual(d.files, ["a.ts +1 -2", "b.ts (new)"]);
    assert.equal(checkpointDraft("", []).done, "");
    assert.match(checkpointDraft("", [{ path: "a", added: 1, removed: 0 }]).done, /Changed 1 file/);
    assert.equal(checkpointDraft("Done.\n```\nsecret code\n```", []).done, "Done. [code]");
  });

  it("redacts secrets before anything is sent", () => {
    const s = redactSecrets(`key ${KEY} gh ghp_${"a".repeat(30)} aws AKIAABCDEFGHIJKLMNOP API_KEY=hunter2 password: "pw 1" postgres://u:pass@db/x -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----`);
    for (const leak of ["jade_live_", "ghp_", "AKIAABCD", "hunter2", "pw 1", ":pass@", "abc"]) assert.ok(!s.includes(leak), `${leak} in ${s}`);
  });

  it("progress lines name the latest files, within 500 characters", () => {
    assert.equal(progressText(["a.ts"], 0), "Editing a.ts.");
    assert.equal(progressText(["a", "b", "c", "d", "e"], 2), "Editing e, d, c and 2 more · 2 commands run.");
    assert.equal(progressText([], 1), "Working: ran 1 command.");
    assert.equal(progressText([], 0), "");
    assert.ok(progressText(Array.from({ length: 50 }, (_, i) => `${"p".repeat(200)}${i}`), 0).length <= 500);
  });

  it("knows the agent's own checkpoint commands", () => {
    assert.equal(manualCheckpointIn('npx jadectl checkpoint --done "a" --next "b"'), "checkpoint");
    assert.equal(manualCheckpointIn("npx jadectl@latest done --note x"), "done");
    assert.equal(manualCheckpointIn("jadectl progress hi"), null);
    assert.equal(manualCheckpointIn("echo done"), null);
  });
});

describe("credentials", () => {
  it("reads jadectl's file: the Claude Code key for the default server", () => {
    const w = world({ server: "https://jade.example.com" });
    assert.deepEqual(resolveAuth(w.env, w.home), { server: "https://jade.example.com", key: KEY });
  });

  it("JADE_KEY wins; malformed keys and non-local http are refused", () => {
    const w = world({ server: "https://jade.example.com" });
    assert.equal(resolveAuth({ ...w.env, JADE_KEY: "jade_live_x_yyyyyyyy" }, w.home).key, "jade_live_x_yyyyyyyy");
    assert.equal(resolveAuth({ ...w.env, JADE_KEY: "bad key\nx" }, w.home), null);
    assert.equal(normalizeServer("http://jade.example.com"), null);
    assert.equal(normalizeServer("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
    assert.equal(normalizeServer("https://u:p@jade.example.com"), null);
  });

  it("no file, or a broken one: not connected", () => {
    const w = world({ server: "https://jade.example.com", creds: false });
    assert.equal(resolveAuth(w.env, w.home), null);
    mkdirSync(join(w.config, "jadectl"), { recursive: true });
    writeFileSync(join(w.config, "jadectl", "credentials.json"), "{oops");
    assert.equal(resolveAuth(w.env, w.home), null);
  });
});

describe("state", () => {
  it("the throttle lets one through per window", () => {
    const w = world({});
    const s = new Store(w.data);
    assert.equal(s.claimWindow("s", "p", 60_000), true);
    assert.equal(s.claimWindow("s", "p", 60_000), false);
    assert.equal(s.claimWindow("s", "p", 60_000, Date.now() + 61_000), true);
  });

  it("session ids that aren't plain become hashes (no path tricks)", () => {
    const s = new Store("/x");
    assert.equal(s.sid("abc-123"), "abc-123");
    assert.match(s.sid("../../etc"), /^[0-9a-f]{32}$/);
  });
});

describe("plugin files", () => {
  const json = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));

  it("versions agree", () => {
    assert.equal(json(".claude-plugin/plugin.json").version, VERSION);
    assert.equal(json("package.json").version, VERSION);
  });

  it("hooks use exec form (Windows-safe paths), PostToolUse is async, nothing can block", () => {
    const h = json("hooks/hooks.json").hooks;
    assert.deepEqual(Object.keys(h).sort(), ["PostToolUse", "PreCompact", "SessionEnd", "SessionStart", "Stop"]);
    for (const [ev, groups] of Object.entries(h)) {
      for (const g of groups) {
        for (const x of g.hooks) {
          assert.equal(x.command, "node", ev);
          assert.equal(x.args[0], "${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs", ev);
          assert.ok(!("onFailure" in x), ev);
        }
      }
    }
    assert.equal(h.PostToolUse[0].hooks[0].async, true);
    assert.match("MultiEdit", new RegExp(h.PostToolUse[0].matcher));
  });

  it("the MCP server gets its key from a helper reading jadectl's file, never from a variable the user sets", () => {
    const m = json(".mcp.json").mcpServers.jade;
    assert.equal(m.type, "http");
    assert.ok(!m.headers);
    assert.match(m.headersHelper, /scripts\/mcp-headers\.mjs/);
  });

  it("the marketplace lists this repo as the plugin", () => {
    const mk = json(".claude-plugin/marketplace.json");
    assert.equal(mk.name, "jade");
    assert.deepEqual(mk.plugins.map((p) => [p.name, p.source]), [["jade", "./"]]);
  });
});
