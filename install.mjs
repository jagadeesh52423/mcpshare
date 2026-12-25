// Moves the named ~/.mcp.json servers behind one shared background service.
// node install.mjs [--apply] [--port N] [--allow-codex-break] [--allow-lost-confirmation=<server>] <server>...   Without --apply nothing is written.
// config.json keeps each moved entry in servers.<name>.stdio: the service starts it from there, and so can clients that need stdio (Codex).
import fs from "node:fs"; import path from "node:path"; import { randomBytes } from "node:crypto";
import { CONFIG, DIR, HOME, INSTALLED, LABEL, MCP, PLIST, TOKEN, domain, format, launchctl, parse, removeService, request, sleep, span, splice, write } from "./lib.mjs";

// Only servers checked as safe to share (SHARING.md). Add one here after checking it.
const LONG = { timeoutMs: 9e5 }, KNOWN = {
  mongodb: { tools: Object.fromEntries(["aggregate", "aggregate-db", "find", "count", "explain", "export", "collection-schema", "collection-storage-size", "db-stats"].map(t => [t, LONG])) },
  graylog: { switchTool: "use_connection" }, eventengine: { switchTool: "use_connection" } };
const CONFIRMS = ["mongodb", "mongodb-prod"]; // ask the user before a drop or delete, but only a client that can be asked
const DEFAULT_MS = 3e5, MARGIN_MS = 6e4; // Claude must wait longer than the adapter: queueing for a slot comes on top of the limit

const argv = process.argv.slice(2), apply = argv.includes("--apply"), at = argv.indexOf("--port"), allowBreak = argv.includes("--allow-codex-break");
const port = at < 0 ? 38900 : Number(argv[at + 1]);
const names = [...new Set(argv.filter((a, i) => !a.startsWith("--") && (at < 0 || i !== at + 1)))];
const lostFlag = name => "--allow-lost-confirmation=" + name;
let interrupted = false;
const stopIfInterrupted = () => { if (interrupted) throw new Error("interrupted"); };

function plan() {
  if (!names.length || !Number.isInteger(port) || argv.some(a => a.startsWith("--") && !["--apply", "--port", "--allow-codex-break", ...CONFIRMS.map(lostFlag)].includes(a))) throw new Error("usage: node install.mjs [--apply] [--port N] [--allow-codex-break] [--allow-lost-confirmation=<server>] <server>...");
  if (fs.existsSync(INSTALLED) || fs.existsSync(PLIST)) throw new Error("already installed: run uninstall.mjs first, then install every server you want shared");
  const file = fs.realpathSync(MCP), text = fs.readFileSync(file, "utf8"), all = parse(file, text).mcpServers;
  const servers = {}, longest = {};
  for (const name of names) {
    const e = all?.[name];
    if (CONFIRMS.includes(name) && !argv.includes(lostFlag(name))) throw new Error(`${name}: asks the user to confirm drops and deletes, and behind this service it would run them without asking. Use its own HTTP mode instead (a later step)${Object.hasOwn(KNOWN, name) ? `, or add ${lostFlag(name)}` : ""}`);
    if (!Object.hasOwn(KNOWN, name)) throw new Error(`${name}: not checked as safe to share (see SHARING.md); this installer knows ${Object.keys(KNOWN).join(", ")}`);
    if (!e) throw new Error(`${name}: not in ${MCP}`);
    const odd = Object.keys(e).filter(k => !["type", "command", "args", "env"].includes(k));
    if (odd.length || (e.type ?? "stdio") !== "stdio" || typeof e.command !== "string") throw new Error(`${name}: not a plain stdio entry${odd.length ? ` (has ${odd.join(", ")})` : ""}`);
    if (JSON.stringify([e.command, e.args, e.env]).includes("${")) throw new Error(`${name}: uses \${...}, which the service would not expand`);
    servers[name] = { shared: true, stdio: e, timeoutMs: DEFAULT_MS, ...KNOWN[name] };
    longest[name] = Math.max(DEFAULT_MS, ...Object.values(KNOWN[name].tools ?? {}).map(t => t.timeoutMs));
  }
  return { file, text, servers, longest };
}

// The servers Codex would lose: its entry runs a sync script against ~/.mcp.json, and that script does not look in ~/.mcp-share yet.
function codexBreaks() {
  let toml;
  try { toml = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "config.toml"), "utf8"); } catch (e) { if (e.code === "ENOENT") return []; throw e; }
  const tables = toml.split(/^(?=[ \t]*\[)/m);
  return names.filter(name => tables.some(table => {
    if (!new RegExp(`^[ \\t]*\\[mcp_servers\\.("?)${name}\\1\\]`).test(table)) return false;
    const script = table.match(/"([^"\n]*import-codex-mcp\.py)"/)?.[1];
    if (!script || !table.includes('"--run"')) return false; // Codex's own entry, not a synced one
    try { return !fs.readFileSync(script, "utf8").includes(".mcp-share"); } catch { return true; }
  }));
}

const xml = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function plist() {
  const node = process.execPath, adapter = path.join(import.meta.dirname, "adapter.mjs"), out = path.join(DIR, "adapter.log");
  // launchd starts with a bare PATH; the servers are started as "node", "npx" or "uv"
  const PATH = [path.dirname(node), path.join(HOME, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const s = v => `<string>${xml(v)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${s(LABEL)}
  <key>ProgramArguments</key><array>${[node, adapter, CONFIG].map(s).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key>${s(PATH)}</dict>
  <key>WorkingDirectory</key>${s(HOME)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>45</integer>
  <key>StandardOutPath</key>${s(out)}
  <key>StandardErrorPath</key>${s(out)}
</dict>
</plist>
`;
}

async function healthy(token, servers) {
  let up = false;
  for (const until = Date.now() + 3e4; !up && Date.now() < until; await sleep(200)) {
    stopIfInterrupted();
    up = await request(port, token, "_status", { method: "GET", ms: 2000 }).then(r => r.status === 200, () => false);
  }
  if (!up) throw new Error(`the service did not come up on port ${port}; see ${DIR}/adapter.log`);
  for (const [name, s] of Object.entries(servers)) {
    stopIfInterrupted();
    const fail = step => { throw new Error(`${name}: ${step} failed; see ${DIR}/adapter.log`); };
    const init = await request(port, token, name, { body: { id: 1, method: "initialize", params: {} } }).catch(() => fail("initialize"));
    if (!init.result) fail("initialize");
    const list = await request(port, token, name, { sid: init.sid, body: { id: 2, method: "tools/list", params: {} } }).catch(() => fail("tools/list"));
    const tools = list.result?.tools;
    if (!tools?.length) fail("tools/list");
    if (s.switchTool && !tools.some(t => t.name === s.switchTool)) fail(`finding the tool ${s.switchTool}`);
    if (s.switchTool) { // these servers start and list their tools even when they cannot read their own config file
      const r = await request(port, token, name, { sid: init.sid, body: { id: 3, method: "tools/call", params: { name: "list_connections" } } }).catch(() => fail("list_connections"));
      if (!r.result || r.result.isError || /^No connections found/.test(r.result.content?.[0]?.text)) fail("finding a connection in its own config file");
    }
    await request(port, token, name, { method: "DELETE", sid: init.sid });
    console.log(`healthy: ${name} (${tools.length} tools)`);
  }
}

async function install({ file, text, servers, longest }) {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { interrupted = true; });
  fs.mkdirSync(DIR, { recursive: true }); fs.chmodSync(DIR, 0o700);
  const backup = path.join(DIR, `mcp.json.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  write(backup, text);
  console.log("backup:", backup);
  const token = randomBytes(32).toString("hex"), entries = {};
  let next = text;
  for (const name of names) {
    const url = `http://127.0.0.1:${port}/${name}`, [a, b] = span(text, name);
    entries[name] = { url, before: text.slice(a, b) };
    next = splice(next, name, format(next, name, { type: "http", url, headers: { Authorization: "Bearer " + token }, timeout: longest[name] + MARGIN_MS }));
  }
  try {
    write(TOKEN, token);
    write(CONFIG, JSON.stringify({ port, tokenFile: TOKEN, servers }, null, 2) + "\n");
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    write(PLIST, plist());
    launchctl("bootstrap", domain, PLIST);
    await healthy(token, servers);
    stopIfInterrupted();
    write(INSTALLED, JSON.stringify({ entries }));
    // ~/.mcp.json changes last, so no session ever sees an entry that does not answer
    if (fs.readFileSync(file, "utf8") !== text) throw new Error(`${MCP} changed during the install`);
    write(file, next);
  } catch (e) {
    const undone = await removeService().then(() => "undone: the service is removed", u => `not undone, run uninstall.mjs: ${u.message}`);
    throw new Error(`${e.message}\n${undone}; ${MCP} is unchanged`);
  }
  console.log(`installed: ${names.join(", ")}. Restart Claude Code sessions to use the shared servers.`);
}

try {
  const planned = plan();
  for (const name of names) console.log(`${apply ? "sharing" : "would share"}: ${name} at http://127.0.0.1:${port}/${name}, limit ${DEFAULT_MS / 1000} s${planned.longest[name] > DEFAULT_MS ? `, long reads ${planned.longest[name] / 1000} s` : ""}`);
  const broken = codexBreaks();
  if (broken.length) console.log(`warning: Codex would lose ${broken.join(", ")}: its sync script cannot start http entries and does not read ${DIR} yet`);
  if (apply && broken.length && !allowBreak) throw new Error("not installed: change the Codex sync script first, or add --allow-codex-break");
  if (apply) await install(planned);
  else console.log("dry run: nothing was written. Add --apply to install.");
} catch (e) { console.error(e.message); process.exitCode = 1; }
