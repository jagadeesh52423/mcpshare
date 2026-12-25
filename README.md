# mcp-share

One shared background copy of some MCP servers for all Claude Code sessions on this Mac. Read SHARING.md before sharing another server.

## Use

    node install.mjs graylog eventengine                   # dry run: writes nothing
    node install.mjs --apply graylog eventengine
    node ctl.mjs status
    node ctl.mjs reload <server>                           # after rebuilding a server, or editing its entry or its own config file
    node uninstall.mjs

Restart running Claude Code sessions after an install or uninstall. After an install the old ones keep their own copies and go on working; after an uninstall the shared servers are gone for them.
A server reads its own config file (such as `~/.graylog-mcp/config.json`) only when it starts, so a new session no longer picks up an edit: reload it.
An uninstall gives back the exact text of ~/.mcp.json, but the file stays closed to group and others (0600).

The service runs `adapter.mjs` from this folder, so do not move or delete the folder while it is installed.
To add or remove a shared server: uninstall, then install with the full list. A new server also needs an entry in `KNOWN` in install.mjs.

## Files, all in ~/.mcp-share/

- `config.json`: port, limits (300 s) and the servers with their credentials. `servers.<name>.stdio` is the entry that was in ~/.mcp.json: change a password there, then reload. Codex reads it too, and an uninstall puts it back. If you raise a limit, also raise `timeout` of that entry in ~/.mcp.json above it.
- `token`, `installed.json` (the replaced entries), `mcp.json.bak-*` (the whole file before an install; holds credentials, delete old ones).
- `adapter.log`: emptied when over 1 MB. No arguments, answers or secrets.

## After a node upgrade

The service is started with the absolute path of the node that ran install.mjs, and its PATH begins with that folder.
Switch to the new node, then, before removing the old version:

    node uninstall.mjs && node install.mjs --apply graylog eventengine

## Limits

- A server that asks the user for confirmation must not go behind the service: the question is lost and the call can run without it. SHARING.md says how to check. For this reason install.mjs refuses mongodb and mongodb-prod; `--allow-lost-confirmation=mongodb` overrides it for mongodb only.
- The servers get launchd's environment plus their `env` entry, not your shell's. A variable a server read from the shell must go into its `env`.
- Codex (`~/import-codex-mcp.py`) reads ~/.mcp.json and cannot start http entries. `--apply` is refused while it would lose a server this way; it passes once the script reads `servers.<name>.stdio` from ~/.mcp-share/config.json, or with `--allow-codex-break`.

## Tests

    node limits.mjs && node restart.mjs && node stress.mjs && node check-install.mjs
