import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where Jade lives when nothing else says so. Self-hosted: `npx jadectl connect --server <url>` saves yours. */
export const DEFAULT_SERVER = "https://jade.yup.fyi";
/** The key this plugin prefers: the one `jadectl connect` made for Claude Code. */
export const TOOL = "claude-code";
const TOOLS = ["claude-code", "codex", "cursor"];
/** An agent key as Jade issues it. Anything else (a broken file, a value with a newline) is never sent. */
const KEY_RE = /^[A-Za-z0-9_-]{8,256}$/;

/**
 * jadectl's credentials file, the same path jadectl uses: ~/.config/jadectl/credentials.json, XDG_CONFIG_HOME
 * respected. Shape: { version, default, servers: { "<url>": { workspace, keys: { "<tool>": { key, name } } } } }.
 */
export const credentialsPath = (env = process.env, home = homedir()) => join(env.XDG_CONFIG_HOME || join(home, ".config"), "jadectl", "credentials.json");

export function loadCredentials(env = process.env, home = homedir()) {
  try {
    const v = JSON.parse(readFileSync(credentialsPath(env, home), "utf8"));
    if (v && typeof v === "object" && v.servers && typeof v.servers === "object" && !Array.isArray(v.servers)) {
      return { default: typeof v.default === "string" ? v.default : null, servers: v.servers };
    }
  } catch {
    // Missing or broken: treated as "not connected". jadectl connect writes a good one.
  }
  return { default: null, servers: {} };
}

/** A server address without a trailing slash; https, or http only on this machine. Null for anything else. */
export function normalizeServer(s) {
  if (typeof s !== "string" || !s.trim()) return null;
  const v = s.trim().replace(/\/+$/, "");
  let u;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.protocol === "https:") return v;
  if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return v;
  return null;
}

const origin = (s) => {
  try {
    return new URL(s).origin.toLowerCase();
  } catch {
    return null;
  }
};

/** The credentials entry for a server: the exact address, else one on the same origin. */
export function serverEntry(creds, server) {
  if (creds.servers[server]) return creds.servers[server];
  const o = origin(server);
  if (!o) return null;
  for (const [k, v] of Object.entries(creds.servers)) if (origin(k) === o) return v;
  return null;
}

/** Claude Code's key, else (like jadectl) the first key this machine has. Only well-formed keys. */
export function pickKey(keys) {
  if (!keys || typeof keys !== "object") return null;
  for (const t of [TOOL, ...TOOLS]) {
    const k = keys[t]?.key;
    if (typeof k === "string" && KEY_RE.test(k)) return k;
  }
  return null;
}

/**
 * The server and key the hooks use. A key only ever goes to the origin it was issued for:
 *  - JADE_KEY (as jadectl reads it) goes to the credentials file's default server, or to https://jade.yup.fyi when
 *    there is no credentials file. JADE_SERVER may move it only to an origin that file already lists; any other
 *    JADE_SERVER turns the hooks off rather than send the key somewhere new.
 *  - Otherwise, the key `jadectl connect` saved for the default server (or for JADE_SERVER, if the file has one).
 * Null when this machine isn't connected: every hook then does nothing.
 */
export function resolveAuth(env = process.env, home = homedir()) {
  const creds = loadCredentials(env, home);
  const known = Object.keys(creds.servers).map(normalizeServer).filter(Boolean);
  const listed = (s) => known.find((k) => origin(k) === origin(s)) ?? null;
  let server;
  if (env.JADE_SERVER) {
    const given = normalizeServer(env.JADE_SERVER);
    server = given ? listed(given) : null;
    if (!server) return null;
  } else {
    server = normalizeServer(creds.default || "") ?? (known.length ? null : env.JADE_KEY ? DEFAULT_SERVER : null);
  }
  if (!server) return null;
  if (env.JADE_KEY) return KEY_RE.test(env.JADE_KEY) ? { server, key: env.JADE_KEY } : null;
  const key = pickKey(serverEntry(creds, server)?.keys);
  return key ? { server, key } : null;
}

/**
 * The plugin's own folder for caches and session state: CLAUDE_PLUGIN_DATA (Claude Code sets it for hooks and keeps
 * it across updates), else ~/.cache/jade-plugin.
 */
export const dataDir = (env = process.env, home = homedir()) => env.CLAUDE_PLUGIN_DATA || join(env.XDG_CACHE_HOME || join(home, ".cache"), "jade-plugin");

/** JADE_PLUGIN_DISABLE=1 turns every hook off without uninstalling. */
export const disabled = (env = process.env) => /^(1|true|yes)$/i.test(String(env.JADE_PLUGIN_DISABLE ?? ""));
