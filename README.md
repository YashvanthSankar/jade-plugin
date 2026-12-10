# Jade for Claude Code

**Your agents never start from zero.** This plugin gives every Claude Code session a short, ranked brief of the
task it's on (where it stands, what's settled, the rules for the files you're touching), and keeps that task's
progress and checkpoints current while you work. You don't change how you work.

[![CI](https://github.com/YashvanthSankar/jade-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/YashvanthSankar/jade-plugin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

It needs a [Jade](https://jade.yup.fyi) workspace (hosted at jade.yup.fyi, or your own server) and a machine
connected with [`jadectl`](https://github.com/YashvanthSankar/jadectl). Without those, it stays silent and does
nothing.

## Before and after

**Without it**, a new session knows nothing. You paste where you left off, re-explain the decision you made
yesterday, and the agent re-reads files to rediscover the rules:

```text
$ claude
> continue the passkeys work
● I don't have context on previous work. Could you tell me what's been done so far?
```

**With it**, the session starts briefed from the task's last checkpoint:

```text
$ claude
  ⎿ SessionStart · jade · briefed from ORB-12

<jade-brief task="ORB-12" tokens="1412" budget="1500">
## Where it stands  checkpoint 3 of 7
Done: registration endpoint; credentials stored per device (passkeys table, migration 0042)
Next: verify assertions in apps/api/src/routes/auth.ts; check the signature counter
## Settled. Don't reopen
D1 Use @simplewebauthn/server. Why: handles every attestation format
## Rules for the files you'll touch
- Never log raw credential IDs            apps/api/auth/**
## Open
- Sam (comment): do the email-code fallback before removing passwords.
</jade-brief>

> continue
● Picking up ORB-12 at step 4 from checkpoint 3: verifying assertions in routes/auth.ts with
  @simplewebauthn/server (D1). I won't log credential IDs.
```

And when the session ends, the next one (yours, a teammate's, or another agent's) starts from what this one did.

## Install

Connect this machine to Jade once (a person approves it in the browser), then add the plugin:

```sh
npx jadectl connect
claude plugin marketplace add YashvanthSankar/jade-plugin
claude plugin install jade@jade
```

Run these in a terminal, not inside a Claude Code session. Restart Claude Code afterwards. Newer versions of
`jadectl connect` offer to install the plugin for you.

From inside Claude Code you can also type `/plugin marketplace add YashvanthSankar/jade-plugin`, then
`/plugin install jade@jade`.

**Self-hosting Jade?** Connect with `npx jadectl connect --server https://jade.your-company.com` and set
`JADE_SERVER` to the same address in the environment Claude Code starts from (the MCP server address is read
from it; the hooks read it from jadectl's credentials).

## What it does

| When | What the plugin does | Sent to Jade |
| :- | :- | :- |
| **Session start** (new, `/clear`, after compaction) | Finds the task this machine's key holds *for this repo*, asks Jade for its brief for the files your branch changed, and adds it to the session (at most 10,000 characters). Waits at most ~0.75 s; if Jade is slow or offline it uses the last brief for this repo (labelled with its age) and refreshes it in the background. | Task ref, changed file paths |
| **After Edit / Write / Bash** (in the background) | Notes which repo files were edited and how many commands ran; sends one progress line at most every 2 minutes ("Editing src/auth.ts, …"). This also keeps the task's claim alive. | File paths, a command count |
| **End of each turn** (Stop) | In a detached background process: if this session edited files and the branch changed since the last checkpoint, saves a checkpoint draft: *done* from Claude's last message (trimmed, secrets removed), *next* if Claude stated one, and the changed files with line counts. At most every 5 minutes. | Summary text, file paths, line counts |
| **Before compaction** | Writes a snapshot of the session's state to disk (local only) and saves a checkpoint, so the compacted session and the brief after it have the latest. Prints nothing (printing would change the summary). | As above |
| **Session end** | Flushes any pending progress and checkpoint in the background. | As above |

It also adds:

- **The Jade MCP server** (`jade`), so Claude can read tasks, memory and checkpoints directly. Its key comes
  from jadectl's credentials through a small helper (`scripts/mcp-headers.mjs`); you never paste a key or set an
  environment variable. If you already added Jade with `jadectl connect`, Claude Code keeps your existing server
  and skips the plugin's copy (same address, so it counts as a duplicate).
- **A skill** (`/jade:jade`), which tells Claude how to record plan steps, decisions with their reasons, and
  questions for you with `jadectl`, and how to treat comments people leave on the task.

If Claude saves its own checkpoint (`jadectl checkpoint`, or the MCP `checkpoint` tool), the automatic draft
stands down until the branch changes again. A session that only reads or talks never saves one.

### Which task?

One Claude Code key serves every repo on your machine, so the plugin only picks a task when nothing says it
lives elsewhere: the branch names it (`feat/orb-12-passkeys`), it was claimed from this repo, or its project
matches the repo name. A task claimed from another repo is never used. If it's ambiguous, the plugin does
nothing. Claim one with `npx jadectl next` (or ask Claude to "take the next Jade task") and the plugin picks it
up within two minutes.

## Privacy

- **Transcripts never leave your machine.** The plugin sends structured events only: task refs, repo-relative
  file paths, line counts, a command count, and a trimmed summary of Claude's last message for checkpoints.
- **No file contents, no diffs, no shell commands, no prompts.** Files outside the repo are never named.
- **Secrets are stripped** from the checkpoint summary before it's sent (API keys, tokens, private keys,
  `password=…` style assignments, credentials in URLs). Still, don't paste secrets into chats you checkpoint.
- **Your key** stays in jadectl's credentials file (owner-only). The plugin reads it, sends it only to the
  server it was issued for (never through a redirect), and never writes it anywhere: its own cache under
  Claude Code's plugin data folder holds only a hash of it.
- Everything is sent only to your Jade server. Jade's privacy policy: <https://jade.yup.fyi/privacy>.

## Safe by design

- Every hook exits 0 on any error and never blocks Claude Code (no `decision: block`, ever).
- Nothing is printed unless there is a brief to add.
- Network work after a turn runs in a detached background process, so Claude Code never waits for it.
- Hooks run with exec form (`node <script>`): no shell, paths with spaces work, and Windows works without
  Git Bash.
- Zero dependencies. Needs Node 18 or newer on your PATH (jadectl needs it too). Without `node`, the hooks can't run and Claude Code carries on as usual.

## Settings

All optional, as environment variables in the shell Claude Code starts from:

| Variable | Effect |
| :- | :- |
| `JADE_PLUGIN_DISABLE=1` | Turns every hook off without uninstalling. |
| `JADE_BRIEF_BUDGET=2500` | Brief size in tokens (500–4000). Default: your workspace's setting. |
| `JADE_SERVER` | Your Jade address, if self-hosted. |
| `JADE_KEY` | Use this agent key instead of jadectl's (as `jadectl` does). |
| `JADE_PLUGIN_DEBUG=1` | Log hook errors to `plugin.log` in the plugin's data folder. |

## Uninstall

```sh
claude plugin uninstall jade@jade
claude plugin marketplace remove jade
```

Claude Code deletes the plugin's data folder (cached briefs and session state) when you uninstall. Your
jadectl connection and Jade's records stay; remove the key on Jade's Agents page if you want it gone too.

## FAQ

**Does it slow Claude Code down?** Session start waits at most about 0.75 s, and less when Jade answers sooner.
Everything else runs in the background.

**Does it work offline?** Yes. The session starts at once with the last brief for that repo, or with nothing.

**Do I need the brief endpoint?** The brief comes from Jade's `GET /api/v1/brief`. On a Jade server that doesn't
have it yet, the plugin uses the task's resume packet (last checkpoint, notes and project memory) instead.

**Codex, Cursor?** They have no hooks like Claude Code's. Use `npx jadectl next` and `npx jadectl brief`, and
paste `npx jadectl agent-guide` into the repo's AGENTS.md.

**Will it touch my repo?** No. It only reads git (with `--no-optional-locks`, so it never takes git's index lock
while Claude works) and never writes to your repo.

**Where does it keep its state?** In Claude Code's plugin data folder (`~/.claude/plugins/data/jade-jade/`):
cached briefs, per-session state, compaction snapshots and a small log. Sessions older than a week are removed.

## Development

```sh
npm test                                  # node --test, no dependencies
claude plugin validate .                  # the manifest, hooks and MCP config
claude --plugin-dir .                     # try it in a real session
```

Security reports: see [SECURITY.md](SECURITY.md). License: [MIT](LICENSE).
