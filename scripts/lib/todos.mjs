import { clip, redactSecrets } from "./capture.mjs";
import { hash } from "./state.mjs";

/**
 * Claude Code's own plan for the session, as a list of steps the plugin can mirror into the Jade task's checklist:
 *  - TodoWrite: the whole list each time (`todos: [{ content, status, activeForm }]`);
 *  - TaskCreate / TaskUpdate (the newer task tools): one item at a time, by id;
 *  - ExitPlanMode: the approved plan's numbered steps (all still to do).
 * Everything here is deterministic: no guessing which step a todo "means". A Jade step and a todo match only when
 * their normalized text is the same (the k-th copy of a text matches the k-th copy).
 */

/** The API's limits for a plan: 50 steps of at most 500 characters. */
export const MAX_STEPS = 50;
const STEP_MAX = 500;

/* eslint-disable no-control-regex -- removing control characters is the point */
/** A step's text as it leaves the machine: one line, no markdown marks, no control characters, secrets redacted. */
export function stepText(s) {
  const t = String(s ?? "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ")
    .replace(/[‪-‮⁦-⁩]/g, "")
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return clip(redactSecrets(t), STEP_MAX);
}

/** The text two steps are compared by: case, spacing, quotes and trailing punctuation don't count. */
export function normStep(s) {
  return String(s ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .replace(/[\s.:;,!]+$/, "")
    .trim();
}

const STATUSES = new Set(["pending", "in_progress", "completed"]);

/** TodoWrite's input as the plugin's list: [{ text, status }], empty texts dropped. */
export function fromTodoWrite(input) {
  const todos = Array.isArray(input?.todos) ? input.todos : [];
  const out = [];
  for (const t of todos.slice(0, 200)) {
    if (!t || typeof t !== "object") continue;
    const text = stepText(t.content);
    if (text) out.push({ text, status: STATUSES.has(t.status) ? t.status : "pending" });
  }
  return out;
}

/** Task ids sort as numbers when they are numbers ("2" before "10"), else as text. */
const byId = (a, b) => {
  const x = Number(a.id);
  const y = Number(b.id);
  if (Number.isFinite(x) && Number.isFinite(y) && x !== y) return x - y;
  return String(a.id).localeCompare(String(b.id));
};

/**
 * The list after one TaskCreate or TaskUpdate call. `items` is the current list (with ids); returns the new list, or
 * null when the call changes nothing the plugin keeps (a failed call, an unknown id, a field it doesn't use).
 */
export function applyTaskTool(items, tool, input, response) {
  const list = Array.isArray(items) ? items.map((x) => ({ ...x })) : [];
  if (tool === "TaskCreate") {
    const id = response?.task?.id;
    const text = stepText(input?.subject ?? response?.task?.subject);
    if (id === undefined || id === null || !text) return null;
    const at = list.findIndex((x) => x.id === String(id));
    if (at >= 0) list[at].text = text;
    else list.push({ id: String(id), text, status: "pending" });
    return list.sort(byId).slice(0, 200);
  }
  if (tool === "TaskUpdate") {
    if (response && typeof response === "object" && response.success === false) return null;
    const id = input?.taskId;
    const at = list.findIndex((x) => x.id === String(id));
    if (at < 0) return null;
    if (input.status === "deleted") {
      list.splice(at, 1);
      return list;
    }
    let changed = false;
    if (STATUSES.has(input.status) && list[at].status !== input.status) {
      list[at].status = input.status;
      changed = true;
    }
    const text = input.subject !== undefined ? stepText(input.subject) : "";
    if (text && text !== list[at].text) {
      list[at].text = text;
      changed = true;
    }
    return changed ? list : null;
  }
  return null;
}

/**
 * The steps of an approved plan (ExitPlanMode), only when the plan states them plainly:
 *  1. numbered headings (`### 1. Add the column`, `## Step 2: Backfill`), numbered 1, 2, 3…; else
 *  2. the longest numbered list at the left margin, numbered 1, 2, 3… (sub-bullets and blank lines inside it are
 *     fine; a heading or another paragraph ends it); else
 *  3. checkbox items at the left margin (`- [ ] Add the column`).
 * Fewer than 2 steps (a plan in prose): none. Code blocks never count.
 */
export function stepsFromPlan(markdown) {
  const lines = String(markdown ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?(?:```|$)/g, "")
    .split("\n");
  const done = (texts) => {
    const out = texts.map(stepText).filter(Boolean);
    return out.length >= 2 ? out.slice(0, MAX_STEPS) : [];
  };

  const heads = [];
  for (const l of lines) {
    const m = /^#{1,6}\s+(?:step\s+)?(\d{1,2})\s*[.):\-–—]\s*(.+)$/i.exec(l);
    if (m) heads.push({ n: Number(m[1]), text: m[2] });
  }
  if (heads.length >= 2 && heads.every((h, i) => h.n === i + 1)) return done(heads.map((h) => h.text));

  let best = [];
  let run = [];
  const close = () => {
    if (run.length > best.length) best = run;
    run = [];
  };
  for (const l of lines) {
    const m = /^(\d{1,2})[.)]\s+(.+)$/.exec(l);
    if (m) {
      const n = Number(m[1]);
      if (n === run.length + 1) run.push(m[2]);
      else {
        close();
        if (n === 1) run.push(m[2]);
      }
      continue;
    }
    if (!l.trim() || /^\s+\S/.test(l)) continue; // blank, or inside the item (indented)
    close(); // a heading or a paragraph at the margin ends the list
  }
  close();
  if (best.length >= 2) return done(best);

  const boxes = lines.map((l) => /^[-*+]\s+\[[ xX]\]\s+(.+)$/.exec(l)?.[1]).filter(Boolean);
  return done(boxes);
}

/** A fingerprint of the list (texts and states): the same list is never sent twice. */
export const todoSignature = (items) => hash(items.map((x) => `${x.status}\u0000${x.text}`).join("\n")).slice(0, 24);

const TARGET = { pending: "todo", in_progress: "doing", completed: "done" };

/**
 * What to send so the Jade checklist follows the session's list.
 * @param {{ text: string, state?: string }[]} server the task's plan steps, in order
 * @param {{ text: string, status: string }[]} local the session's list
 * @param {{ owned?: boolean }} opts owned: the plugin wrote this checklist in this session and nobody changed its text
 * @returns {{ replace: string[] | null, ticks: { step: number, state: string }[] }}
 *  - no checklist yet: `replace` is the list's texts (it becomes the checklist);
 *  - the plugin's own checklist and the list's texts changed: `replace` is the new texts;
 *  - anyone else's checklist (a person's, or one an agent set with `plan`): never replaced, only ticked;
 *  - ticks: steps whose matching todo is completed become done, in progress become doing. Never backwards, never a
 *    skipped step. A step that is new (or whose text changed) in a replace takes the todo's state as it is.
 */
export function planChanges(server, local, { owned = false } = {}) {
  const items = local.filter((x) => x && x.text).slice(0, 200);
  const cur = (Array.isArray(server) ? server : []).map((s) => ({ text: String(s?.text ?? ""), state: s?.state ?? "todo" }));
  const texts = items.slice(0, MAX_STEPS).map((x) => x.text);
  let replace = null;
  let after = cur.map((s) => ({ ...s, fresh: false }));
  const same = cur.length === texts.length && cur.every((s, i) => normStep(s.text) === normStep(texts[i]));
  if (texts.length && (!cur.length || (owned && !same))) {
    replace = texts;
    // The server keeps each position's state when it rewrites a step's text: a changed position is a new step.
    after = texts.map((t, i) => ({ text: t, state: cur[i]?.state ?? "todo", fresh: !cur[i] || normStep(cur[i].text) !== normStep(t) }));
  }
  // The k-th todo with a text matches the k-th step with the same text.
  const pool = new Map();
  for (const x of items) {
    const k = normStep(x.text);
    if (!pool.has(k)) pool.set(k, []);
    pool.get(k).push(x);
  }
  const ticks = [];
  after.forEach((s, i) => {
    const match = pool.get(normStep(s.text))?.shift();
    if (!match) return;
    const want = TARGET[match.status] ?? "todo";
    if (s.fresh) {
      if (s.state !== want) ticks.push({ step: i + 1, state: want });
      return;
    }
    if (want === "done" && (s.state === "todo" || s.state === "doing")) ticks.push({ step: i + 1, state: "done" });
    else if (want === "doing" && s.state === "todo") ticks.push({ step: i + 1, state: "doing" });
  });
  return { replace, ticks };
}
