# mcp-share

One shared background copy of some MCP servers for all Claude Code sessions on this Mac. Read SHARING.md before sharing another server.

## Use

    node install.mjs                       # dry run: writes nothing
    node install.mjs --apply               # sets up the service, with no servers yet
    node ctl.mjs add <server>              # dry run: what it would do, and what to check first
    node ctl.mjs add <server> --checked    # moves that entry of ~/.mcp.json behind the running service
    node ctl.mjs remove <server>           # moves it back
    node ctl.mjs status
    node ctl.mjs reload <server>           # after rebuilding a server, or editing its entry or its own config file
    node uninstall.mjs                     # moves every server back and removes the service

A server reads its own config file (such as `~/.graylog-mcp/config.json`) only when it starts, so a new session no longer picks up an edit: reload it.
An uninstall or a remove gives back the exact text of the entry, but ~/.mcp.json stays closed to group and others (0600).
The service runs `adapter.mjs` from this folder, so do not move or delete the folder while it is installed.

## Changing this folder's code

Restart the service once, at a quiet moment; the shared servers and sessions stay:

    launchctl kill SIGTERM gui/$UID/local.mcp-share    # running calls get up to 30 s to finish, then launchd starts it again
    node ctl.mjs status                                # must say "up"; if not, see ~/.mcp-share/adapter.log

A session whose calls fail three times in a row while the service is down reconnects as a new one, on the server's default environment: choose it again.
To go back to older code, first `remove` the servers that have a `cwd` (older code ignores it), then put the old code back and restart the same way.

## Adding and removing

Neither restarts the service: the other servers, their processes, open sessions and running calls are untouched.
Running sessions keep their own copy of an added server. They lose a removed one until they restart, on its default environment, or until it is added again, on the environment they chose.

Options of `add`, kept in config.json:

- `--switch-tool T`: the tool that changes what the server works on (such as `use_connection`); each session keeps its own choice.
- `--check-tool T`: a read-only tool without arguments whose success proves that the server read its own config.
- `--timeout SECONDS`: the limit of a call (300), also for the start of the server, which may include a download.
- `--tool-timeout TOOL=SECONDS`: another limit for one tool; may be repeated.
- `--wait-tool TOOL=ARG:SECONDS`: a tool that waits as long as the caller asks, in seconds, in its argument ARG. SECONDS is the longest wait; such calls do not count against the cap of 10 running calls. May be repeated.

`add` checks the server through the service before it changes ~/.mcp.json: it starts, lists its tools, has the named ones, the check tool answers, and it is not a MongoDB server that offers drops or deletes. On a failure, or if it is interrupted, ~/.mcp.json is unchanged; run `add` again, or `remove` to drop what was left in the service.
To change an option, `remove` and `add` again.

`add` refuses an entry that would behave differently behind the service: not stdio, `${...}` placeholders (`${cmd:...}` is left for the server to resolve), a relative `cwd`, already shared, a MongoDB server without `--readOnly`, and one Codex would lose.

## Files, all in ~/.mcp-share/

- `config.json`: port, limits (300 s) and the servers with their credentials. `servers.<name>.stdio` is the entry that was in ~/.mcp.json: change a password there, then reload. Codex reads it too, and a remove or uninstall puts it back. If you raise a limit, also raise `timeout` of that entry in ~/.mcp.json above it.
- `token`, `installed.json` (the replaced entries), `mcp.json.bak-*` (the whole file before each add; holds credentials, delete old ones), `lock` (one add, remove, install or uninstall at a time).
- `adapter.log`: emptied when over 1 MB. No arguments, answers or secrets.

## After a node upgrade

The service is started with the absolute path of the node that ran install.mjs, and its PATH begins with that folder.
Switch to the new node, then, before removing the old version:

    node ctl.mjs status                                 # the servers; note their options in config.json, uninstall deletes it
    node uninstall.mjs && node install.mjs --apply    # then add each server again, with its options

## Limits

- A server that asks the user for confirmation must not go behind the service: the question is lost and the call can run without it. SHARING.md says how to check. `add` can only recognise the MongoDB server, and refuses it unless it is read-only; for every other server, `--checked` is your word that you looked.
- The servers get launchd's environment plus their `env` entry, not your shell's. A variable a server read from the shell must go into its `env`. Without a `cwd` in the entry they start in your home folder.
- Codex (`~/import-codex-mcp.py`) reads ~/.mcp.json and cannot start http entries. `add` is refused while it would lose the server this way; it passes once the script reads `servers.<name>.stdio` from ~/.mcp-share/config.json, or with `--allow-codex-break`.

## Tests

    node limits.mjs && node restart.mjs && node stress.mjs && node check-install.mjs
