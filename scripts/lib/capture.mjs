import { hash } from "./state.mjs";

/**
 * What leaves the machine is structured and short: file paths, line counts, and a trimmed summary of the agent's
 * last message for a checkpoint. Before any text is sent, things that look like secrets are replaced.
 */
const SECRET_PATTERNS = [
  /\b(jade|stw)_live_[A-Za-z0-9_-]+/g,
  /\bsk-(?:ant-|proj-|live-|test-|or-)?[A-Za-z0-9_-]{10,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\b(?:rk|pk|sk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\brzp_(?:live|test)_[A-Za-z0-9]{6,}/g,
  /\bre_[A-Za-z0-9_]{12,}/g,
  /\bwhsec_[A-Za-z0-9+/=_-]{8,}/g,
  /\bnpm_[A-Za-z0-9]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*){0,2}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/gi,
];
/** `Bearer <token>`, `Basic <creds>`. */
const AUTH_HEADER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
/** `API_KEY=…`, `stripeSecret: "…"`, `export DB_PASSWORD=…`, `JWT_PEPPER=…` (any case). */
const ASSIGNMENT = /\b([A-Za-z0-9_.-]*(?:key|secret|token|pepper|salt|passw(?:or)?d|passphrase|pwd|credential|authorization|cookie)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s,;]+)/gi;
/** "the password is hunter2", "token was abc", "secret: x". */
const SPOKEN = /\b(password|passphrase|passcode|pin|secret|token|api[ _-]?key|private key|access key|key)(\s+(?:is|was|=|:)\s+|\s*:\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\S+)/gi;

export function redactSecrets(s) {
  let out = String(s ?? "");
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
  out = out.replace(AUTH_HEADER, (_m, k) => `${k} [redacted]`);
  out = out.replace(ASSIGNMENT, (_m, k, sep) => `${k}${sep}[redacted]`);
  return out.replace(SPOKEN, (m, k, sep, v) => (v === "[redacted]" ? m : `${k}${sep}[redacted]`));
}

const NEXT_HEAD = /^\s*(?:#{1,6}\s*)?(?:[*_]{1,2})?(next(?:\s+steps?)?|what'?s\s+next|remaining|still\s+to\s+do|to\s*do|follow[- ]ups?)(?:[*_]{1,2})?\s*(?::|-|–|—)?\s*(?:[*_]{1,2})?\s*(.*)$/i;

/** Markdown to plain-ish text: code blocks become "[code]", emphasis and heading marks go, blank runs collapse. */
function plain(s) {
  return String(s ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?(```|$)/g, "[code]")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/^\s*#{1,6}\s*/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Cuts at a sentence or line end near `max`, never mid-word when it can help it. */
export function clip(s, max) {
  const t = String(s ?? "").trim();
  if (t.length <= max) return t;
  const window = t.slice(0, max - 1);
  const at = Math.max(window.lastIndexOf(". "), window.lastIndexOf(".\n"), window.lastIndexOf("\n"));
  const cut = at > max * 0.5 ? window.slice(0, at + 1) : window.slice(0, Math.max(window.lastIndexOf(" "), max * 0.8));
  return `${cut.trim()}…`;
}

/** Splits the agent's last message into what it says is done and what it says comes next (if it says). */
export function splitMessage(message) {
  const lines = plain(message).split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.length <= 200 && NEXT_HEAD.test(l) && (/[:\-–—]/.test(l) || /^\s*(next steps?|what'?s next|remaining)\s*$/i.test(l))) {
      start = i;
      break;
    }
  }
  if (start < 0) return { done: lines.join("\n").trim(), next: "" };
  const first = NEXT_HEAD.exec(lines[start])?.[2]?.trim() ?? "";
  const body = [];
  if (first) body.push(first);
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) {
      if (body.length) break;
      continue;
    }
    body.push(l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim());
  }
  return { done: lines.slice(0, start).join("\n").trim(), next: body.join("; ").trim() };
}

export const NO_NEXT = "Not stated in the session. Pick up from Done and the files listed (auto-saved by the jade plugin).";

/** A checkpoint draft from the last message and the branch's diff stats. Fields fit the API's limits. */
export function checkpointDraft(message, stats) {
  const { done, next } = splitMessage(redactSecrets(message ?? ""));
  const files = stats.slice(0, 50).map((f) => clip(f.added_file ? `${f.path} (new)` : `${f.path} +${f.added} -${f.removed}`, 300));
  // Only the first paragraph, at most 300 characters: the summary, not the whole message.
  const firstPara = done.split(/\n\s*\n/).map((p) => p.trim()).find(Boolean) ?? "";
  const doneText = clip(firstPara.replace(/\n+/g, " "), 300) || (files.length ? `Changed ${files.length} file${files.length === 1 ? "" : "s"} (no summary in the session).` : "");
  return { done: doneText, next: clip(next, 600) || NO_NEXT, files };
}

/** A short progress line from the files touched since the last update. Fits the API's 500 characters. */
export function progressText(files, commands) {
  const n = files.length;
  if (!n) return commands ? `Working: ran ${commands} command${commands === 1 ? "" : "s"}.` : "";
  const shown = files.slice(-3).reverse();
  const more = n - shown.length;
  const line = `Editing ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}${commands ? ` · ${commands} command${commands === 1 ? "" : "s"} run` : ""}.`;
  return clip(line, 480);
}

/** The progress line for events (the files travel separately, as paths). */
export function progressSummary(files, commands) {
  const f = files ? `Editing ${files} file${files === 1 ? "" : "s"}` : "";
  const c = commands ? `${commands} command${commands === 1 ? "" : "s"} run` : "";
  return f && c ? `${f} · ${c}.` : f ? `${f}.` : c ? `Working: ${c}.` : "Working.";
}

/** A fingerprint of the branch's changes: a checkpoint is only worth saving when this moved. */
export const statsSignature = (stats) => hash(stats.map((f) => `${f.path}:${f.added}:${f.removed}`).join("\n")).slice(0, 24);

/** Shell commands that already save a checkpoint or finish the task (the auto checkpoint then stands down). */
export function manualCheckpointIn(command) {
  const c = String(command ?? "");
  if (/\bjadectl(?:@[\w.-]+)?\s+(?:done)\b/.test(c)) return "done";
  if (/\bjadectl(?:@[\w.-]+)?\s+(?:checkpoint|release)\b/.test(c)) return "checkpoint";
  return null;
}
