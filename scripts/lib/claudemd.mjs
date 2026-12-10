import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * CLAUDE.md dedupe, matching Jade's brief engine exactly (packages/core/src/brief.ts): each text line of the repo's
 * CLAUDE.md is normalised and hashed with cyrb53 (14 hex digits). Only these hashes are sent, never the lines, so the
 * brief can leave out what Claude Code already loads from the repo.
 */
function cyrb53(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** A line as the dedupe compares it: no bullet or number, no ** __ or backticks, one space, lower case, no end period. */
export function normalizeLine(line) {
  return line
    .replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[.;:!]+$/, "")
    .trim();
}

export const lineHash = (line) => cyrb53(normalizeLine(line)).toString(16).padStart(14, "0");

/** The hashes of every text line (no headings, code fences or blanks), once each. */
export function hashes(markdown) {
  const out = [];
  let fence = false;
  for (const raw of String(markdown).replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fence = !fence;
      continue;
    }
    if (fence || /^\s{0,3}#/.test(raw) || !normalizeLine(raw)) continue;
    const h = lineHash(raw);
    if (!out.includes(h)) out.push(h);
  }
  return out;
}

/** Hashes of the repo's CLAUDE.md files Claude Code loads (root, .claude/, local), at most `cap`. */
export function repoClaudeMdHashes(root, cap = 2000) {
  const out = new Set();
  for (const f of ["CLAUDE.md", join(".claude", "CLAUDE.md"), "CLAUDE.local.md"]) {
    let text = "";
    try {
      text = readFileSync(join(root, f), "utf8").slice(0, 512 * 1024);
    } catch {
      continue;
    }
    for (const h of hashes(text)) if (out.size < cap) out.add(h);
  }
  return [...out];
}
