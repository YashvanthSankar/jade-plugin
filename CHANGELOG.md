# Changelog

## 0.1.0 (2026-12-10)

First release.

- SessionStart: the task's ranked brief for the files the branch changed (`GET /api/v1/brief`), at most 10,000
  characters, within ~0.75 s; the last brief for the repo when Jade is slow or offline; the task's resume packet on
  servers without the brief endpoint.
- PostToolUse (async): files touched and a progress line at most every 2 minutes.
- Stop / PreCompact / SessionEnd: checkpoint drafts in a detached background process, only when the session worked
  and the branch changed; a local snapshot before compaction.
- The Jade MCP server, keyed from jadectl's credentials by a headersHelper.
- The `jade` skill: plan steps, decisions, questions and comments with jadectl.
