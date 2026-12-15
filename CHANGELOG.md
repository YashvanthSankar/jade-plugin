# Changelog

## 0.3.2 (2026-12-15)

- Uses jadectl 0.1.8 (OpenCode and Pi in `jadectl connect`, `jadectl import --issues`, quoted task text in `jadectl next`).

## 0.3.1 (2026-12-15)

Ready for Anthropic's plugin directory.

- The MCP server's address is the `mcp_url` plugin option (`https://jade.yup.fyi/mcp` by default; nothing to set
  on install). The directory accepts only an `https://` address or a plugin option there, so
  `${JADE_SERVER:-…}` is gone. Self-hosted: set `mcp_url` with `/plugin configure jade@jade`; `JADE_SERVER`
  still picks the hooks' server.
- `plugin.json` declares the one host the plugin reaches (`network.hosts`: jade.yup.fyi) and a listing icon.
- README: a "Data and network" section with every request the hooks make, what each carries, and what never
  leaves the machine. Security reports go through jade.yup.fyi/contact.
- The skill, the brief and the README pin `npx jadectl@0.1.7`.

## 0.3.0 (2026-12-12)

Claude Code's todo list becomes the task's checklist in Jade, so you can watch it tick.

- PostToolUse now listens for `TodoWrite`, the task tools (`TaskCreate`, `TaskUpdate`) and `ExitPlanMode`, only
  for a session that holds a Jade task. The list is kept in the session's state (texts redacted with the same
  rules as checkpoints, clipped to 500 characters, at most 50 steps sent).
- No checklist on the task yet: the list becomes it (`POST /api/v1/pages/task/:ref/plan` with `steps`). After
  that, a step is ticked when the todo with the same normalized text (case, spacing, backticks and trailing
  punctuation ignored; the k-th copy of a text matches the k-th) is completed, and marked doing when it starts
  (`{ step, state }`). Nothing fuzzier.
- A checklist the plugin didn't write in this session (a person's, or an agent's from `plan`) is never replaced,
  and its steps never move backwards. The plugin's own checklist follows the list when Claude adds, removes or
  renames items.
- An approved plan (ExitPlanMode) sets an empty checklist from its steps when it states them plainly: numbered
  headings, else the longest numbered list, else checkboxes. Prose plans give nothing. Claude's own list then
  takes over the plugin's checklist.
- The checklist is read with the read-only `GET /api/v1/pages/task/:ref/plan` (older servers: the task page,
  `GET /api/v1/pages/task/:ref`). Neither marks anything read. Nothing is printed: stdout stays SessionStart's only.
- At most one sync every 5 seconds per session, one at a time, after a 1-second wait for a burst of task
  creations; the same list is never sent twice. A failed sync is silent and goes out with the next edit or
  command; a task the server has no pages for is not asked about again in that session (another task still is).
- Pins jadectl 0.1.6 in the skill, the brief and the README.

## 0.2.0 (2026-12-11)

Tell your agents once: the brief no longer waits for a claimed task.

- SessionStart with no task claimed for this repo now adds the **repo-level brief**, headed "Jade: rules and
  context for ORB": the project's rules and gotchas (the ones for the files the branch changed first), its
  decisions and layout, the open tasks, and where the last agent stopped. It comes from `POST /api/v1/brief` with
  the repo's name and folder (names only, never the remote URL); Jade finds the project the repo was imported into,
  else the one whose key or name the repo names, among the projects the key can reach. Needs a Jade server with
  repo-level briefs; an older server answers 400 and the plugin stays silent.
- A project with nothing in it yet gets one line on how to add the first rule. A repo that isn't linked to a
  project gets one line on how to link it (`npx jadectl import --project KEY`), at most once per repo every 30
  days (recorded in the plugin's data folder), and never for a repo with no git remote. Outside a git repo,
  nothing.
- Repo-level briefs are cached per repo like task briefs, so a slow or offline Jade still starts the session at
  once (labelled with the copy's age) and refreshes in the background. The same deadline, timeouts and key rule
  apply.
- Brief text is run through the plugin's secret redaction before it reaches the session. The note says to follow
  only rules a person approved; what the repo import wrote comes in its own section, not reviewed yet.
- The repo-level brief is asked for alongside the task lookup (no extra round trip). When the lookup says there is
  no task here, a slow or failing Jade can only fall back to a cached repo-level brief, never an old task's.
- Remote URLs lose any credentials before the repo name is taken.
- Cached briefs and per-repo notices older than 30 days are swept.
- A session with no task still sends no progress or checkpoints.

## 0.1.2 (2026-12-11)

- The skill tells agents to always state `next` when checkpointing, and to use `jadectl plan` (no arguments) to see
  the full plan. It notes the server now fills a missing `next` from the plan.
- Pins jadectl 0.1.3 (whole-plan output in `next`, `claim` and `plan`) in the skill, the brief and the README.

## 0.1.1 (2026-12-10)

Security review fixes.

- A task is used only when it clearly belongs to the repo (branch, the repo it was claimed from, or the project's
  key or name in the repo name). Otherwise nothing is sent, even when the key holds just one task.
- Keys go only to the origin they were issued for: `JADE_KEY` to jadectl's server (or jade.yup.fyi without
  jadectl); `JADE_SERVER` can only pick a server jadectl connected.
- Much wider secret redaction (Bearer headers, Razorpay, Resend, webhook, npm, JWT, `*_KEY=`/`*_SECRET=`/
  `*_TOKEN=`/`*_PEPPER=`/`PASSWORD=` and "the password is …"); a checkpoint's *done* is the first paragraph, at
  most 300 characters. Secret-like file names (`.env*`, `*secret*`, `*.pem`, `*.key`, `id_rsa*`…) are never sent.
- git runs with fsmonitor, hooks, pagers, external diff and textconv off.
- Responses over 256 KB are refused; SessionStart answers within ~0.65 s of process start; hard time limits per
  hook (PreCompact 4 s); one task lookup at a time per session; throttles and session state are lock-safe.
- The MCP key helper runs as `node scripts/mcp-headers.mjs` from the plugin folder (no path in a shell command).
- Aligned with Jade's Notebook API: the brief is `POST /api/v1/brief` with the session id and hashes of the
  repo's CLAUDE.md lines (cyrb53, as the server computes them); progress and files touched go to `POST /api/v1/events`
  (with the older progress call as a fallback and a 10-minute claim keep-alive); a paused run gets one line instead
  of a brief.
- The skill uses `npx jadectl@0.1.2`, with `plan`, `decide` and `brief`.

## 0.1.0 (2026-12-10)

First release.

- SessionStart: the task's ranked brief for the files the branch changed (`GET /api/v1/brief`), at most 10,000
  characters, within ~0.75 s (0.1.0); the last brief for the repo when Jade is slow or offline; the task's resume packet on
  servers without the brief endpoint.
- PostToolUse (async): files touched and a progress line at most every 2 minutes.
- Stop / PreCompact / SessionEnd: checkpoint drafts in a detached background process, only when the session worked
  and the branch changed; a local snapshot before compaction.
- The Jade MCP server, keyed from jadectl's credentials by a headersHelper.
- The `jade` skill: plan steps, decisions, questions and comments with jadectl.
