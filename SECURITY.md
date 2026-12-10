# Security policy

This plugin runs on your machine with your permissions and reads your Jade agent key, so security reports are very
welcome.

## Reporting a vulnerability

Please **don't open a public issue**. Email **yashvanth@yashvanth.com**, or use GitHub's
[private vulnerability reporting](https://github.com/YashvanthSankar/jade-plugin/security/advisories/new), with
what you found, its impact, and steps to reproduce.

## What the plugin already does

- Sends the agent key only as a Bearer header to the Jade server it was issued for; requests never follow
  redirects; plain `http://` only for localhost.
- The MCP headers helper prints a key only for a server on the same origin as one in jadectl's credentials file,
  and lives outside `bin/`, so Claude's Bash tool can't run it by name.
- Never writes the key to disk (the cache holds a hash of it); data files are owner-only.
- Sends structured events only (task refs, repo-relative paths, line counts, a trimmed and secret-stripped
  summary). Never transcripts, file contents, diffs or shell commands.
- Text from Jade is stripped of control characters, wrapped in `<jade-brief>` (the text can't close the tag),
  introduced as notes rather than instructions, and capped at 10,000 characters.
- Every hook exits 0 and never blocks Claude Code.
