# Sharing an MCP server safely

## Before sharing a server
Answer these, then run `node ctl.mjs add <server> --checked`. Without `--checked` nothing is written.

1. Does it remember anything between calls (a chosen connection, a session setting, an open transaction)? All sessions share one copy. A choice made by one tool is kept per session with `--switch-tool`; anything else reaches the next caller, so do not share it.
2. Does it ask the user to confirm a call (elicitation)? Behind the adapter that question is lost, and many servers then run the call without asking. Such a server must not go behind the adapter.
   Check: `grep -rniE --exclude-dir=node_modules 'elicit|inputRequired|createMessage|listRoots|getClientCapabilities' <source folder>`. Any hit: read it before sharing.
   The adapter answers such a request with an error and logs its name once. It cannot see a server that checks for client support first and skips the question, so the log does not replace this check.
3. Does it reach production? The service is a local port: anything with the token in ~/.mcp.json can call it.
4. Does it depend on the session's folder or shell environment? Behind the service it has neither.
5. Does a tool wait as long as the caller asks (a build, a job)? Name it with `--wait-tool`, or it is cut at the normal limit and holds one of the 10 call slots.

## Findings from real Claude sessions (2026-12-25, haiku, `claude -p`)
- Claude Code gives up on a call to an HTTP server after about 60 s by default and sends no cancel. Every shared entry in ~/.mcp.json needs `"timeout"` (ms) above the adapter's own limit.
- Reload of one server: running calls are answered. Full stop: the agent sees "result unknown, check before retrying" and did not retry blindly (6 of 6), but it does retry when a check wrongly says the write is missing (2 of 2, the write ran twice).
- Adapter down: "ECONNREFUSED"; the same session works again afterwards, on its environment.
- Claude never sends DELETE at session end; session entries expire after a day without use, or 30 days once the session chose an environment.
- On a 404 Claude Code opens a new session by itself and repeats the call, without telling the agent: a chosen environment is lost silently. So the service answers a known session with an error, never a 404. The same happens after three failed calls in a row while the service is down.
- Not tested: interactive sessions and teammates for the above, sonnet and opus retry behaviour, launchd.
