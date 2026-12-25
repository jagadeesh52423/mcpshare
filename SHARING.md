# Sharing an MCP server safely

## Before sharing a server: does it ask the user anything?
A server can ask the user to confirm a call (elicitation). Behind the adapter that question is lost, and many servers then run the call without asking. Such a server must not go behind the adapter.
Check: `grep -rniE --exclude-dir=node_modules 'elicit|inputRequired|createMessage|listRoots|getClientCapabilities' <source folder>`. Any hit: read it before sharing.
The adapter answers such a request with an error and logs its name once. It cannot see a server that checks for client support first and skips the question, so the log does not replace this check.

## Findings from real Claude sessions (2026-12-25, haiku, `claude -p`)
- Claude Code gives up on a call to an HTTP server after about 60 s by default and sends no cancel. Every shared entry in ~/.mcp.json needs `"timeout"` (ms) above the adapter's own limit.
- Reload of one server: running calls are answered. Full stop: the agent sees "result unknown, check before retrying" and did not retry blindly (6 of 6), but it does retry when a check wrongly says the write is missing (2 of 2, the write ran twice).
- Adapter down: "ECONNREFUSED"; the same session works again afterwards, on its environment.
- Claude never sends DELETE at session end; session entries expire after a day.
- Not tested: interactive sessions and teammates for the above, sonnet and opus retry behaviour, launchd.
