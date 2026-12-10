# Changelog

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
- The skill and brief use `npx jadectl@0.1`.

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
