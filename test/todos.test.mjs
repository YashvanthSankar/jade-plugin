import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyTaskTool, fromTodoWrite, normStep, planChanges, stepText, stepsFromPlan, todoSignature } from "../scripts/lib/todos.mjs";

const L = (...xs) => xs.map(([text, status = "pending"]) => ({ text, status }));
const S = (...xs) => xs.map(([text, state = "todo"]) => ({ text, state }));

describe("todo list → checklist", () => {
  it("an empty checklist takes the list, with started and finished states", () => {
    assert.deepEqual(planChanges([], L(["A", "completed"], ["B", "in_progress"], ["C"])), {
      replace: ["A", "B", "C"],
      ticks: [
        { step: 1, state: "done" },
        { step: 2, state: "doing" },
      ],
    });
  });

  it("someone else's checklist: never replaced, only exact (normalized) matches ticked, never backwards", () => {
    const server = S(["Add the table", "done"], ["Verify assertions"], ["Ship it", "skipped"], ["Write docs", "doing"]);
    const local = L(["add the  TABLE.", "pending"], ["`Verify` assertions", "completed"], ["Ship it", "completed"], ["Write docs", "pending"], ["New thing", "completed"]);
    assert.deepEqual(planChanges(server, local, { owned: false }), { replace: null, ticks: [{ step: 2, state: "done" }] });
  });

  it("no fuzzy matching: a near text is not a match", () => {
    assert.deepEqual(planChanges(S(["Add the table"]), L(["Add a table", "completed"])).ticks, []);
  });

  it("repeated texts match in order (the k-th to the k-th)", () => {
    assert.deepEqual(planChanges(S(["Run tests"], ["Fix"], ["Run tests"]), L(["Run tests", "completed"], ["Fix", "completed"], ["Run tests"])).ticks, [
      { step: 1, state: "done" },
      { step: 2, state: "done" },
    ]);
  });

  it("the plugin's own checklist follows the list; a changed position takes the todo's state, a kept one only moves forward", () => {
    const server = S(["A", "done"], ["B", "done"]);
    const r = planChanges(server, L(["A", "pending"], ["X", "pending"], ["B", "completed"]), { owned: true });
    assert.deepEqual(r.replace, ["A", "X", "B"]);
    // Position 2 was "B" (done) and is now "X" (pending): set back to todo. Position 3 is new: done.
    assert.deepEqual(r.ticks, [
      { step: 2, state: "todo" },
      { step: 3, state: "done" },
    ]);
    assert.deepEqual(planChanges(S(["A"], ["B"]), L(["a"], ["b."]), { owned: true }).replace, null, "same texts: no replace");
  });

  it("an empty list changes nothing", () => {
    assert.deepEqual(planChanges(S(["A"]), [], { owned: true }), { replace: null, ticks: [] });
    assert.deepEqual(planChanges([], []), { replace: null, ticks: [] });
  });

  it("at most 50 steps", () => {
    const many = Array.from({ length: 60 }, (_, i) => [`Step ${i + 1}`]);
    assert.equal(planChanges([], L(...many)).replace.length, 50);
  });
});

describe("todo text", () => {
  it("TodoWrite: content and status; empty items dropped; markdown marks and control characters removed; secrets redacted", () => {
    const items = fromTodoWrite({ todos: [{ content: "Fix **auth**\u0007 in `api`", status: "in_progress", activeForm: "Fixing" }, { content: "  ", status: "pending" }, { content: "token is abc123secret", status: "weird" }] });
    assert.deepEqual(items, [
      { text: "Fix auth in api", status: "in_progress" },
      { text: "token is [redacted]", status: "pending" },
    ]);
    assert.deepEqual(fromTodoWrite({}), []);
  });

  it("long text is clipped to the API's 500 characters", () => {
    assert.ok(stepText("word ".repeat(300)).length <= 500);
  });

  it("normalizing ignores case, spacing, backticks and trailing punctuation", () => {
    assert.equal(normStep("  Add the `passkeys`  Table. "), normStep("add the passkeys table"));
    assert.notEqual(normStep("Add the table"), normStep("Add a table"));
  });

  it("the signature changes with a state or a text", () => {
    const a = todoSignature(L(["A"]));
    assert.notEqual(a, todoSignature(L(["A", "completed"])));
    assert.notEqual(a, todoSignature(L(["B"])));
    assert.equal(a, todoSignature(L(["A"])));
  });
});

describe("the task tools", () => {
  it("TaskCreate adds by id (number order), TaskUpdate changes status or subject, deleted removes, failures change nothing", () => {
    let list = applyTaskTool([], "TaskCreate", { subject: "Second" }, { task: { id: "2", subject: "Second" } });
    list = applyTaskTool(list, "TaskCreate", { subject: "Tenth" }, { task: { id: "10", subject: "Tenth" } });
    list = applyTaskTool(list, "TaskCreate", { subject: "First" }, { task: { id: "1", subject: "First" } });
    assert.deepEqual(list.map((x) => x.text), ["First", "Second", "Tenth"]);
    list = applyTaskTool(list, "TaskUpdate", { taskId: "2", status: "completed" }, { success: true });
    assert.equal(list[1].status, "completed");
    list = applyTaskTool(list, "TaskUpdate", { taskId: "1", subject: "First, renamed" }, { success: true });
    assert.equal(list[0].text, "First, renamed");
    assert.equal(applyTaskTool(list, "TaskUpdate", { taskId: "1", owner: "me" }, { success: true }), null, "a field the plugin doesn't keep");
    assert.equal(applyTaskTool(list, "TaskUpdate", { taskId: "99", status: "completed" }, { success: true }), null, "unknown id");
    assert.equal(applyTaskTool(list, "TaskUpdate", { taskId: "1", status: "completed" }, { success: false }), null, "failed call");
    assert.equal(applyTaskTool(list, "TaskCreate", { subject: "x" }, "Error: nope"), null, "failed create");
    list = applyTaskTool(list, "TaskUpdate", { taskId: "10", status: "deleted" }, { success: true });
    assert.deepEqual(list.map((x) => x.id), ["1", "2"]);
  });
});

describe("steps from an approved plan", () => {
  it("numbered headings", () => {
    assert.deepEqual(stepsFromPlan("# Plan\n## 1. Add the column\ntext\n## 2. Backfill\n### Step 3: Drop the old one"), ["Add the column", "Backfill", "Drop the old one"]);
  });

  it("the longest numbered list at the margin; sub-bullets, blank lines and code blocks don't break or add steps", () => {
    const md = "## Files\n1. a.ts\n2. b.ts\n\n## Steps\n1. Add the table\n   - detail\n\n2. Write the route\n```\n3. not a step\n```\n3. Remove passwords\n4. Run tests\n\nThen ship.";
    assert.deepEqual(stepsFromPlan(md), ["Add the table", "Write the route", "Remove passwords", "Run tests"]);
  });

  it("checkboxes when there is no numbered list", () => {
    assert.deepEqual(stepsFromPlan("- [ ] One\n- [x] Two\n  - [ ] nested"), ["One", "Two"]);
  });

  it("a plan in prose (or one step) gives none", () => {
    assert.deepEqual(stepsFromPlan("We will refactor the auth module and then test it."), []);
    assert.deepEqual(stepsFromPlan("1. Only one step"), []);
    assert.deepEqual(stepsFromPlan("1. One\n3. Three"), [], "not numbered 1, 2, 3");
    assert.deepEqual(stepsFromPlan(null), []);
  });
});
