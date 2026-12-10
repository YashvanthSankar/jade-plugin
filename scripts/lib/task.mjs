import { call } from "./api.mjs";

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const REF_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
export const validRef = (r) => typeof r === "string" && REF_RE.test(r);

/** True when the branch names the task: `feat/orb-12-passkeys` names ORB-12 (not ORB-120). */
export function refInBranch(ref, branch) {
  if (!branch || !validRef(ref)) return false;
  const esc = ref.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${esc}($|[^0-9])`).test(branch.toLowerCase());
}

/**
 * Which task held by this key belongs to this session. One Claude Code key serves every repo on the machine, so a
 * task is only picked when nothing says it lives elsewhere:
 *  - strong: the branch names the task, or the task's open run was claimed from this repo;
 *  - medium: the task's project key or name matches the repo or folder name;
 *  - excluded: the run was claimed from a different repo (and the branch doesn't name it);
 *  - anything else is never picked, even when it is the key's only task: a session in an unrelated repo must not
 *    request a brief for it (with this repo's file names) or write progress and checkpoints to it.
 * Returns the ref, or null when there is no real match or it's ambiguous (then nothing is sent or shown).
 * @param {{ ref: string, projectId?: string }[]} tasks in-progress tasks held by the key
 * @param {Record<string, { repo?: string | null } | null>} runs open run per ref
 * @param {{ id: string, key: string, name: string }[]} projects
 * @param {{ repo?: string, folder?: string, branch?: string } | null} info
 */
export function pickTask(tasks, runs, projects, info) {
  const names = new Set([info?.repo, info?.folder].map(norm).filter((n) => n.length >= 2));
  const tokens = new Set([info?.repo, info?.folder].flatMap((n) => String(n ?? "").toLowerCase().split(/[^a-z0-9]+/)).filter((n) => n.length >= 2));
  // The project is "in the repo name": its key or name is the whole name or one of its words (orb-app → ORB), or
  // its name (4+ characters) is part of it (orbit-app → Orbit).
  const projectMatches = (p) => {
    const k = norm(p.key);
    const n = norm(p.name);
    return names.has(k) || tokens.has(k) || names.has(n) || tokens.has(n) || (n.length >= 4 && [...names].some((x) => x.includes(n)));
  };
  const strong = [];
  const medium = [];
  for (const t of tasks) {
    if (!validRef(t.ref)) continue;
    const run = runs[t.ref] ?? null;
    const byBranch = refInBranch(t.ref, info?.branch);
    const runRepo = norm(run?.repo);
    if (byBranch || (runRepo && names.has(runRepo))) {
      strong.push(t.ref);
      continue;
    }
    if (runRepo) continue; // claimed from another repo
    const p = projects.find((x) => x.id === t.projectId) ?? { key: t.ref.split("-")[0], name: "" };
    if (projectMatches(p)) medium.push(t.ref);
  }
  if (strong.length) return strong.length === 1 ? strong[0] : null;
  return medium.length === 1 ? medium[0] : null;
}

/**
 * The task this key holds for this repo, from the API (`/agents/me/tasks`, then the open runs and projects only when
 * they can change the answer). Null when the key holds none here. Throws ApiError on network/auth trouble.
 */
export async function findTask(auth, infoOrPromise, timeoutMs = 4000) {
  // The repo lookup (git) and the first call run side by side.
  const [resp, info] = await Promise.all([call(auth, "GET", "/agents/me/tasks", { timeoutMs }), Promise.resolve(infoOrPromise).catch(() => null)]);
  const mine = (resp?.tasks ?? []).filter((t) => t && t.status === "in_progress" && validRef(t.ref));
  if (!mine.length) return null;
  const held = mine.slice(0, 5);
  const branchHits = held.filter((t) => refInBranch(t.ref, info?.branch));
  if (branchHits.length === 1) return branchHits[0].ref;
  const [runList, projects] = await Promise.all([
    Promise.all(held.map((t) => call(auth, "GET", `/tasks/${encodeURIComponent(t.ref)}/runs`, { timeoutMs }).then((r) => (r?.runs ?? []).find((x) => x && !x.endedAt) ?? null, () => null))),
    call(auth, "GET", "/projects", { timeoutMs }).then((r) => r?.projects ?? [], () => []),
  ]);
  const runs = Object.fromEntries(held.map((t, i) => [t.ref, runList[i]]));
  return pickTask(held, runs, projects, info);
}
