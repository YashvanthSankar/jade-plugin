import { execFile } from "node:child_process";
import { basename } from "node:path";

/**
 * Runs git read-only (`--no-optional-locks`, so it never takes the index lock while the agent works) and returns its
 * trimmed stdout, or null on any failure or after `timeoutMs`.
 */
/** Config that keeps a read-only git call from running anything the repo configures (fsmonitor, hooks, pagers). */
const SAFE = ["--no-optional-locks", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "diff.external="];
const GIT_ENV = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" };
/** For `git diff`: no external diff drivers, no textconv filters (both run programs the repo names). */
const DIFF_SAFE = ["--no-ext-diff", "--no-textconv"];

export function git(cwd, args, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      execFile("git", [...SAFE, ...args], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, ...GIT_ENV } }, (err, stdout) => {
        resolve(err ? null : String(stdout ?? "").replace(/\s+$/, ""));
      });
    } catch {
      resolve(null);
    }
  });
}

/** The repo name from an origin URL (`git@github.com:acme/orbit-app.git` → `orbit-app`). */
export function repoNameFromRemote(remote) {
  if (!remote) return "";
  // Credentials in the URL (`https://user:token@host/…`, `git@host:…`) are dropped first.
  return basename(remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/@]*@/i, "$1").replace(/\.git$/, "").replace(/[:/]+$/, "")).replace(/^.*:/, "");
}

/**
 * The repo this session runs in: root folder, branch, repo name (from origin, else the folder), and whether it has an
 * origin remote at all. Null outside git.
 */
export async function repoInfo(cwd) {
  const [root, branch, remote] = await Promise.all([git(cwd, ["rev-parse", "--show-toplevel"]), git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]), git(cwd, ["remote", "get-url", "origin"])]);
  if (!root) return null;
  const folder = basename(root);
  return { root, branch: branch && branch !== "HEAD" ? branch : "", repo: repoNameFromRemote(remote) || folder, folder, hasRemote: !!remote };
}

/** The default branch to compare against: origin/HEAD, else origin/main, origin/master, main, master. */
export async function baseRef(cwd) {
  const head = await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head) return head;
  for (const r of ["origin/main", "origin/master", "main", "master"]) if (await git(cwd, ["rev-parse", "--verify", "--quiet", `${r}^{commit}`])) return r;
  return null;
}

/** Where the branch left the default branch, else HEAD (on the default branch, only uncommitted work counts). */
export async function forkPoint(cwd) {
  const base = await baseRef(cwd);
  const mb = base ? await git(cwd, ["merge-base", "HEAD", base]) : null;
  if (mb) return mb;
  return (await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])) ? "HEAD" : null;
}

const lines = (s) => (s ? s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []);

/**
 * The files this branch changed: committed since the fork point, staged, unstaged, and new (untracked, not ignored).
 * Repo-relative with forward slashes, at most `cap`.
 */
export async function changedFiles(cwd, cap = 40) {
  const fp = await forkPoint(cwd);
  const [diff, untracked] = await Promise.all([fp ? git(cwd, ["diff", ...DIFF_SAFE, "--name-only", fp]) : Promise.resolve(null), git(cwd, ["ls-files", "--others", "--exclude-standard"])]);
  return [...new Set([...lines(diff), ...lines(untracked)])].filter((p) => !secretishPath(p)).slice(0, cap);
}

/**
 * Line counts per changed file since the fork point (binary files count 0), plus new untracked files. Used for the
 * checkpoint's `files` ("apps/api/auth.ts +12 -3"). Only names and counts: never file contents.
 */
export async function diffStats(cwd, cap = 50) {
  const fp = await forkPoint(cwd);
  const [num, untracked] = await Promise.all([fp ? git(cwd, ["diff", ...DIFF_SAFE, "--numstat", fp]) : Promise.resolve(null), git(cwd, ["ls-files", "--others", "--exclude-standard"])]);
  const out = [];
  for (const l of lines(num)) {
    const m = /^(\d+|-)\s+(\d+|-)\s+(.+)$/.exec(l);
    if (m) out.push({ path: m[3], added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
  }
  const seen = new Set(out.map((f) => f.path));
  for (const p of lines(untracked)) if (!seen.has(p)) out.push({ path: p, added: 0, removed: 0, added_file: true });
  return out.filter((f) => !secretishPath(f.path)).slice(0, cap);
}

/**
 * File names that suggest secrets (`.env*`, `*secret*`, keys and certificates, SSH keys, credentials files). Their
 * names are never sent, even as paths, and never counted as touched.
 */
export function secretishPath(p) {
  const name = String(p ?? "").replace(/\\/g, "/").split("/").pop().toLowerCase();
  return (
    /^\.env(\.|$)/.test(name) ||
    name.endsWith(".env") ||
    /secret/.test(name) ||
    /\.(pem|key|p12|pfx|jks|keystore|asc|gpg|ovpn|kdbx)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)/.test(name) ||
    /^(credentials|\.netrc|\.npmrc|\.pypirc|\.htpasswd)(\.|$)/.test(name)
  );
}

/** True on Windows-style paths (`C:\…`, `C:/…`, `\\server\share`). */
const isWinPath = (p) => /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p);

/**
 * A file path the agent touched, relative to the repo root with forward slashes, or null when it is outside the repo
 * (those are never sent). Handles Windows paths (backslashes, any drive-letter case) whatever this machine is.
 */
export function repoRelative(file, root) {
  if (typeof file !== "string" || typeof root !== "string" || !file || !root) return null;
  const win = isWinPath(file) || isWinPath(root);
  const norm = (p) => {
    let s = p.replace(/\\/g, "/");
    const unc = s.startsWith("//");
    s = (unc ? "/" : "") + s.replace(/\/+/g, "/");
    if (s.length > 1) s = s.replace(/\/$/, "");
    return win ? s.replace(/^([A-Za-z]):/, (_, d) => `${d.toLowerCase()}:`) : s;
  };
  const f = norm(file);
  const r = norm(root);
  const isAbs = win ? /^[a-z]:\//.test(f) || f.startsWith("//") : f.startsWith("/");
  let rel;
  if (!isAbs) rel = f.replace(/^\.\//, "");
  else {
    const same = win ? f.toLowerCase().startsWith(`${r.toLowerCase()}/`) : f.startsWith(`${r}/`);
    if (!same) return null;
    rel = f.slice(r.length + 1);
  }
  if (!rel || rel.split("/").some((seg) => seg === "..")) return null;
  return rel.slice(0, 300);
}
