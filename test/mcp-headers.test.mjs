import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HEADERS, KEY, run, world } from "./helpers.mjs";

const headersFor = async (url, w) => JSON.parse((await run(HEADERS, [], "", { ...w.env, ...(url ? { CLAUDE_CODE_MCP_SERVER_URL: url } : {}) })).stdout);

describe("MCP headersHelper", () => {
  it("prints the Claude Code key for the server jadectl connected", async () => {
    const w = world({ server: "https://jade.example.com" });
    assert.deepEqual(await headersFor("https://jade.example.com/mcp", w), { Authorization: `Bearer ${KEY}` });
  });

  it("never prints a key for another origin, plain http, or without a URL", async () => {
    const w = world({ server: "https://jade.example.com" });
    assert.deepEqual(await headersFor("https://evil.example.com/mcp", w), {});
    assert.deepEqual(await headersFor("https://jade.example.com.evil.io/mcp", w), {});
    assert.deepEqual(await headersFor("http://jade.example.com/mcp", w), {});
    assert.deepEqual(await headersFor("", w), {});
  });

  it("prints {} when this machine isn't connected", async () => {
    const w = world({ server: "https://jade.example.com", creds: false });
    assert.deepEqual(await headersFor("https://jade.example.com/mcp", w), {});
  });

  it("finds a self-hosted server under a path by its origin", async () => {
    const creds = { version: 1, default: "https://tools.acme.dev/jade", servers: { "https://tools.acme.dev/jade": { keys: { "claude-code": { key: KEY } } } } };
    const w = world({ server: "https://tools.acme.dev/jade", creds });
    assert.deepEqual(await headersFor("https://tools.acme.dev/jade/mcp", w), { Authorization: `Bearer ${KEY}` });
  });
});
