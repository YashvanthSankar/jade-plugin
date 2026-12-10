#!/usr/bin/env node
/**
 * The Jade MCP server's `headersHelper`: prints {"Authorization":"Bearer <key>"} with the key `jadectl connect`
 * saved for the server Claude Code is connecting to, or {} when this machine has no key for that server.
 *
 * Claude Code runs it at connect time (and on a 401), with CLAUDE_CODE_MCP_SERVER_URL set. A key is only ever
 * printed for a server on the same origin as one in jadectl's credentials file, so the key can't be sent anywhere
 * else even if the URL is changed. It lives in scripts/ (not bin/), so Claude's Bash tool can't run it by name.
 */
import { loadCredentials, pickKey, serverEntry } from "./lib/config.mjs";

function headers() {
  const url = process.env.CLAUDE_CODE_MCP_SERVER_URL;
  if (!url) return {};
  let u;
  try {
    u = new URL(url);
  } catch {
    return {};
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return {};
  const creds = loadCredentials();
  const key = pickKey(serverEntry(creds, u.origin)?.keys);
  return key ? { Authorization: `Bearer ${key}` } : {};
}

let out = {};
try {
  out = headers();
} catch {
  out = {};
}
process.stdout.write(JSON.stringify(out));
