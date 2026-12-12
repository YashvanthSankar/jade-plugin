import { VERSION } from "./version.mjs";

export class ApiError extends Error {
  constructor(status, code, body = null) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** The largest response read (a brief is a few KB; anything near this is not one). */
export const MAX_BODY = 256 * 1024;

/** Reads a response body as text, streamed, giving up past `max` bytes. */
async function readCapped(res, max) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      reader.cancel().catch(() => {});
      throw new ApiError(0, "too_large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

/**
 * One JSON call to `<server>/api/v1<path>` with the agent key as Bearer. Times out (default 4 s), never follows a
 * redirect (the key stays on the server the person chose), and throws ApiError: status 0 means nothing answered.
 * @param {{ server: string, key: string }} auth
 * @param {string} method
 * @param {string} path
 * @param {{ query?: Record<string, string | undefined>, body?: unknown, timeoutMs?: number, session?: string, maxBytes?: number }} [opts]
 */
export async function call(auth, method, path, { query, body, timeoutMs = 4000, session, maxBytes = MAX_BODY } = {}) {
  const url = new URL(`${auth.server}/api/v1${path}`);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  const headers = { accept: "application/json", "user-agent": `jade-plugin/${VERSION}`, authorization: `Bearer ${auth.key}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (session && /^[A-Za-z0-9_-]{1,120}$/.test(String(session))) headers["x-jade-session"] = String(session);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error", signal: ctrl.signal });
    } catch {
      throw new ApiError(0, ctrl.signal.aborted ? "timeout" : "network");
    }
    let text = "";
    try {
      text = await readCapped(res, maxBytes);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(0, ctrl.signal.aborted ? "timeout" : "network");
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) throw new ApiError(res.status, typeof data?.error === "string" ? data.error : `http_${res.status}`, data);
    return data;
  } finally {
    clearTimeout(timer);
  }
}
