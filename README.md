# Jade for Claude Code

**Hand off the work, not the prompt.** [Jade](https://jade.yup.fyi) is the workspace your AI agents work from: a task
board they take work from, a memory of your team's rules and decisions, and a notebook of what each agent did, for
Claude Code and Codex. This plugin starts every Claude Code session in a connected repo with the project's rules and
where the last agent stopped. When the agent holds a task, the session gets that task's brief instead, and Claude
Code's own todo list becomes the task's checklist in Jade, ticking as Claude works through it. You don't change how
you work.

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

**With it**, the session starts with the project's rules, with no task claimed:

```text
$ claude
  ⎿ SessionStart · jade · rules and context for ORB

<jade-brief project="ORB" tokens="388" budget="1500">
Jade: rules and context for Orbit (ORB). No task is claimed in this session.
## Rules for the files on this branch
- Rule: “Never log raw credential IDs” [apps/api/auth/**]
## Project rules and memory
- Rule: “Never push to main; open a PR”
## Where the last agent stopped
ORB-12 “Move sign-in to passkeys” (in progress). Checkpoint 3 h ago:
Done: registration endpoint; credentials stored per device
Next: verify assertions in apps/api/src/routes/auth.ts
## Open tasks
- ORB-12 “Move sign-in to passkeys” · in progress · checkpoint 3 h ago
- ORB-14 “Offline sync for bookings” · todo
To take a task: next_task or claim_task (MCP), or npx jadectl next.
</jade-brief>

> push this fix
● I'll open a PR instead of pushing to main (project rule).
```

And when the agent holds a task, the session starts briefed from that task's last checkpoint:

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
`jadectl connect` offer to install the plugin for you (they ask first; `--plugin` installs without asking).
Needs Claude Code 2.1.238 or newer for the bundled MCP server's key helper; the hooks work on older versions.

From inside Claude Code you can also type `/plugin marketplace add YashvanthSankar/jade-plugin`, then
`/plugin install jade@jade`.

**Self-hosting Jade?** See [Use your own Jade server](#use-your-own-jade-server).

## What it does

| When | What the plugin does | Sent to Jade |
| :- | :- | :- |
| **Session start** (new, `/clear`, after compaction) | Finds the task this machine's key holds *for this repo* and asks Jade for its brief. With no task here, asks for the repo's brief instead: the project's rules, decisions, open tasks and where the last agent stopped. The repo brief is asked for alongside the task lookup, so it costs no extra wait. Either way for the files your branch changed, leaving out what your CLAUDE.md already says, at most 10,000 characters. A project with nothing in it yet gets one line on adding the first rule; a repo with a git remote that isn't linked to a project gets one line on linking it, at most once every 30 days. Answers within ~0.65 s of starting; if Jade is slow or offline it uses the last brief for this repo (labelled with its age) and refreshes it in the background. | Task ref, or the repo's name and folder name (never the remote URL); changed file paths; hashes of your CLAUDE.md lines (never the lines) |
| **After Edit / Write / Bash** (in the background) | Notes which repo files were edited and how many commands ran; at most every 2 minutes sends them to the task's page as events ("Editing 3 files", and the paths). A progress line every 10 minutes keeps the task's claim alive. | File paths, a command count |
| **After Claude updates its own list** (TodoWrite, TaskCreate / TaskUpdate, or an approved plan from plan mode; in the background) | **Claude Code's todo list becomes the task's checklist in Jade, so you can watch it tick.** If the task has no checklist yet, the list becomes it. After that, a step is ticked when the todo with the *same text* is done (and marked "doing" when it starts); case, spacing and trailing punctuation don't count, nothing else is guessed. A checklist a person (or an agent with `plan`) wrote is never replaced: only its steps with the same text are ticked. The plugin's own checklist follows the list when Claude adds or renames items. An approved plan's numbered steps stand in until Claude keeps a list. Never moves a step backwards on a checklist it didn't write. At most one sync every 5 seconds; the same list is never sent twice. | Step texts (secrets removed, at most 50 steps of 500 characters), step states |
| **End of each turn** (Stop) | In a detached background process: if this session edited files and the branch changed since the last checkpoint, saves a checkpoint draft: *done* from the first paragraph of Claude's last message (at most 300 characters, secrets removed), *next* if Claude stated one, and the changed files with line counts. At most every 5 minutes. | Summary text, file paths, line counts |
| **Before compaction** | Writes a snapshot of the session's state to disk (local only) and saves a checkpoint, so the compacted session and the brief after it have the latest. Prints nothing (printing would change the summary). | As above |
| **Session end** | Flushes any pending progress and checkpoint in the background. | As above |

It also adds:

- **The Jade MCP server** (`jade`), so Claude can read tasks, memory and checkpoints directly. Its key comes
  from jadectl's credentials through a small helper (`scripts/mcp-headers.mjs`); you never paste a key or set an
  environment variable. If you also have the `jade` MCP server that older `jadectl connect` versions add, Claude
  Code connects only one of them (same address counts as a duplicate; yours wins). Newer `jadectl connect`
  versions skip that server when the plugin is installed, and offer to remove it when they install the plugin.
- **A skill** (`/jade:jade`), which tells Claude how to record plan steps, decisions with their reasons, and
  questions for you with `jadectl`, and how to treat comments people leave on the task.

If a person paused the task, the session gets one line saying so instead of the brief.

If Claude saves its own checkpoint (`jadectl checkpoint`, or the MCP `checkpoint` tool), the automatic draft
stands down until the branch changes again. A session that only reads or talks never saves one.

### Which project?

The plugin sends the repo's name (from its git remote, credentials stripped) and folder name, never the remote
URL. Jade picks, among the projects your key can reach: the project a person imported this repo into
(`npx jadectl import --project KEY`; an agent's import doesn't count), else the one whose key or whole name is
the repo's name, else the one agents claimed tasks in from this repo in the last 30 days, else the one whose key
or name is a whole word of the repo's name (`orbit-web` → Orbit, `orb-api` → ORB; never inside a word). If the
deciding rule matches two projects, or the rules disagree, Jade doesn't guess. None, or two: the session gets one line on how to link the repo, at most once per repo every 30 days, and never
for a repo with no git remote.
A session with no task sends no progress and no checkpoints.

### Which task?

One Claude Code key serves every repo on your machine, so the plugin only uses a task that clearly belongs to
this repo: the branch names it (`feat/orb-12-passkeys`), it was claimed from this repo, or its project's key or
name is in the repo name (`orb-api`, `orbit-app`). Otherwise it sends nothing at all, even when the key holds
only one task: no brief request, no progress, no checkpoint. If two tasks match, it does nothing too. Claim one
here with `npx jadectl@0.1.8 next` (or ask Claude to "take the next Jade task") and the plugin picks it up.

## Data and network

### Where it connects

The plugin talks to **one host: your Jade server**, which is `https://jade.yup.fyi` unless you
[use your own](#use-your-own-jade-server). It sends nothing to anyone else: no analytics, no telemetry, no third
parties. If no Jade key is set up on this machine (`npx jadectl connect`), the hooks send nothing, and Claude
Code's connection to the MCP server carries no key.

- **The hooks** call Jade's REST API at `<server>/api/v1` over HTTPS. Each request carries your agent key as
  `Authorization: Bearer …` and the plugin's name and version as the user agent; most also carry Claude Code's
  session id (`x-jade-session`). Requests time out after a few seconds and never follow a redirect.
- **The bundled MCP server** is `https://jade.yup.fyi/mcp` (the `mcp_url` option). Claude Code connects to it
  and calls it only when Claude uses a Jade tool. A tool call carries the arguments Claude writes for it, such
  as a task ref or a note.
- **Git** runs on your machine only, to read the repo's name, branch and changed files. The plugin never fetches,
  pushes or writes to your repo.
- **The skill** tells Claude to use `npx jadectl@0.1.8` for some steps. npm downloads jadectl from the npm
  registry the first time, and Claude Code asks you before it runs a command, as with any Bash command.

### What is sent, and when

| When | Request | What it carries |
| :- | :- | :- |
| Session start | `GET /agents/me/tasks`, and, to tell which held task belongs to this repo, `GET /tasks/{ref}/runs` and `GET /projects` | Nothing beyond the key |
| Session start | `POST /brief` (older servers: `GET /tasks/{ref}/resume`) | The task ref, or the repo's name and folder name (never the remote URL); up to 40 changed file paths on this branch; hashes of your CLAUDE.md lines (never the lines); the brief size |
| After edits and commands, at most every 2 minutes | `POST /events` and `POST /tasks/{ref}/progress` | Repo-relative paths of edited files, a command count, the repo name and branch name |
| When Claude updates its todo list or a plan is approved | `GET` and `POST /pages/task/{ref}/plan` | Step texts (secrets removed, at most 50 steps of 500 characters) and each step's state |
| End of a turn, before compaction, session end | `POST /tasks/{ref}/checkpoint` | *Done*: the first paragraph of Claude's last message (at most 300 characters, secrets removed); *next* if Claude stated one; changed file paths with line counts |

Everything after session start happens only for a task this session holds. A session with no task here sends
only the session-start requests.

### What never leaves your machine

Your prompts, Claude's replies (beyond the 300-character checkpoint summary), transcripts, file contents, diffs,
shell commands and their output, CLAUDE.md text, your git remote URL, files outside the repo, and secret-like
files (their names included). The plugin also keeps its own state on your machine only: cached briefs,
per-session state and compaction snapshots in Claude Code's plugin data folder. Session files go after a week,
cached briefs after 30 days, and the whole folder when you uninstall.

### Use your own Jade server

1. Connect this machine to your server: `npx jadectl connect --server https://jade.your-company.com`.
2. For the hooks, set `JADE_SERVER=https://jade.your-company.com` in the environment Claude Code starts from.
3. For the MCP server, set the plugin's `mcp_url` option to `https://jade.your-company.com/mcp`: run
   `/plugin configure jade@jade` in Claude Code, or install with
   `claude plugin install jade@jade --config mcp_url=https://jade.your-company.com/mcp`.

A key only goes to a server jadectl connected. A `JADE_SERVER` anywhere else turns the hooks off, and an
`mcp_url` anywhere else gets no key, rather than your key going somewhere new.

### Privacy

- **Transcripts never leave your machine.** The plugin sends structured events only: task refs, repo-relative
  file paths, line counts, a command count, and a trimmed summary of Claude's last message for checkpoints.
- **Claude's todo items** (the short step texts, and whether each is done) go to the task's checklist, with
  secrets stripped as below. Only for a task this session holds.
- **No file contents, no diffs, no shell commands, no prompts.** Files outside the repo are never named, nor
  are secret-like ones (`.env*`, `*secret*`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, …).
- **Secrets are stripped** from the checkpoint summary before it's sent: provider keys (Anthropic, OpenAI,
  GitHub, Slack, AWS, Stripe, Razorpay, Resend, npm, webhook secrets), `Bearer …` headers, JWTs, private keys,
  `*_KEY=` / `*_SECRET=` / `*_TOKEN=` / `PASSWORD=` assignments, "the password is …", credentials in URLs.
  Still, don't paste secrets into chats you checkpoint.
- **Your key** stays in jadectl's credentials file (owner-only). The plugin reads it, sends it only to the
  server it was issued for (never through a redirect; `JADE_KEY` only to jadectl's server, or jade.yup.fyi when
  jadectl isn't set up), and never writes it anywhere: its own cache under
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
| `JADE_SERVER` | Which of the servers jadectl connected the hooks use (self-hosted). Any other address turns the hooks off. The MCP server's address is the `mcp_url` plugin option. |
| `JADE_KEY` | Use this agent key instead of jadectl's. Sent only to jadectl's server (or jade.yup.fyi without jadectl). |
| `JADE_PLUGIN_DEBUG=1` | Log hook errors to `plugin.log` in the plugin's data folder. |

## Uninstall

```sh
claude plugin uninstall jade@jade
claude plugin marketplace remove jade
```

Claude Code deletes the plugin's data folder (cached briefs and session state) when you uninstall. Your
jadectl connection and Jade's records stay; remove the key on Jade's Agents page if you want it gone too.

## FAQ

**Does it slow Claude Code down?** Session start answers within about 0.65 s of starting (sooner when Jade answers sooner).
Everything else runs in the background.

**Does it work offline?** Yes. The session starts at once with the last brief for that repo, or with nothing.

**Do I have to claim a task to get the rules?** No. Any session in a connected repo starts with the project's
rules and where work stands. Claim a task (`npx jadectl@0.1.8 next`) for that task's own brief and automatic
checkpoints.

**Do I need the brief endpoint?** The brief comes from Jade's `POST /api/v1/brief`. On a Jade server that doesn't
have it yet, the plugin uses the task's resume packet (last checkpoint, notes and project memory) instead; a server
without repo-level briefs gives no brief until a task is claimed.

**Codex, Cursor?** They have no hooks like Claude Code's. Use `npx jadectl@0.1.8 next` and `npx jadectl@0.1.8 brief`, and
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
