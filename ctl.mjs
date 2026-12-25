// node ctl.mjs status | reload <server> | remove <server>
// node ctl.mjs add <server> [--checked] [--switch-tool T] [--check-tool T] [--timeout S] [--tool-timeout TOOL=S]... [--wait-tool TOOL=ARG:S]... [--allow-codex-break]
// add moves one stdio entry of ~/.mcp.json behind the running service; without --checked it writes nothing. remove moves it back.
// config.json keeps the moved entry in servers.<name>.stdio: the service starts it from there, and so can clients that need stdio (Codex).
import fs from "node:fs"; import path from "node:path"; import { parseArgs } from "node:util";
import { CONFIG, DIR, HOME, INSTALLED, MCP, format, lock, parse, request, restore, service, splice, span, write } from "./lib.mjs";

const USAGE = "usage: node ctl.mjs status | reload <server> | remove <server>\n       node ctl.mjs add <server> [--checked] [--switch-tool T] [--check-tool T] [--timeout SECONDS] [--tool-timeout TOOL=SECONDS]... [--wait-tool TOOL=ARG:SECONDS]... [--allow-codex-break]";
const DEFAULT_S = 300, GRACE_MS = 3e4, MARGIN_MS = 6e4; // Claude must wait longer than the adapter: queueing for a slot comes on top of the limit
const QUESTIONS = `Answer these first (SHARING.md), then run again with --checked:
  1. Does the server remember anything between calls (a chosen connection, a session setting, an open transaction)? Only one switching tool is kept per session: --switch-tool.
  2. Does it ask the user to confirm a call? Behind the service that question is lost.
  3. Does it reach production?
  4. Does it depend on the session's folder or shell environment (relative paths, variables not in its env entry)?
  5. Does a tool wait as long as the caller asks? Name it with --wait-tool.`;

const api = () => { const { port, tokenFile } = parse(CONFIG); return { port, token: fs.readFileSync(tokenFile, "utf8").trim() }; };
const call = ({ port, token }, url, options) => request(port, token, url, options).catch(e => { throw new Error(e.name === "TimeoutError" ? "no answer in time: a server that downloads itself first may need a second run" : `down: nothing answers on port ${port}`); });
const reload = (a, name) => call(a, "_reload/" + name, { ms: 29e4 });

// The limits of one server from the options, and the longest of them.
function limits(o) {
  const ms = v => { const n = Number(v); if (!(n > 0 && n <= 86400)) throw new Error(USAGE); return n * 1000; }, tools = {};
  for (const v of o["tool-timeout"] ?? []) { const [, tool, s] = v.match(/^([^=]+)=(.+)$/) ?? []; tools[tool] = { timeoutMs: ms(s) }; }
  for (const v of o["wait-tool"] ?? []) { const [, tool, timeoutArg, s] = v.match(/^([^=]+)=([^:]+):(.+)$/) ?? []; tools[tool] = { timeoutArg, timeoutMs: ms(s) }; }
  const timeoutMs = ms(o.timeout ?? DEFAULT_S);
  return { timeoutMs, tools, longest: Math.max(timeoutMs, ...Object.values(tools).map(t => t.timeoutMs + (t.timeoutArg ? GRACE_MS : 0))) };
}

const CAN_WRITE = "this MongoDB server can write: it asks the user to confirm drops and deletes, and behind the service it would run them without asking. Only one started with --readOnly can be shared";
const readOnly = args => { const set = args.filter(a => /read-?only/i.test(a)); // anything but a plain --readOnly counts as "can write"
  return set.length > 0 && set.every(a => a === "--readOnly" || a === "--readOnly=true") && args[args.indexOf("--readOnly") + 1] !== "false"; };

// The entry to move, or the reason it would behave differently behind the service.
function movable(name, e, port) {
  const no = why => { throw new Error(`${name}: ${why}`); };
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) no("only letters, digits, _ . - can go into the service's address");
  if (!e) no(`not in ${MCP}`);
  if (String(e.url).startsWith(`http://127.0.0.1:${port}/`)) no("already shared");
  const odd = Object.keys(e).filter(k => !["type", "command", "args", "env", "cwd"].includes(k)), args = e.args ?? [];
  if (odd.length || (e.type ?? "stdio") !== "stdio" || typeof e.command !== "string" || !Array.isArray(args) || args.some(a => typeof a !== "string")) no(`not a plain stdio entry${odd.length ? ` (has ${odd.join(", ")})` : ""}`);
  if (e.cwd !== undefined && !path.isAbsolute(e.cwd)) no("its cwd is relative to the session's folder");
  // ${cmd:...} is not a placeholder of Claude Code: the server resolves it itself
  if (/\$\{(?!cmd:)/.test(JSON.stringify([e.command, args, e.env, e.cwd]))) no("uses ${...}, which the service would not expand");
  if (/mongodb-mcp-server/.test(JSON.stringify([e.command, args])) && !readOnly(args)) no(CAN_WRITE);
  return e;
}

// Whether Codex would lose this server: its entry runs a sync script against ~/.mcp.json, and that script does not look in ~/.mcp-share yet.
function codexBreaks(name) {
  let toml;
  try { toml = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "config.toml"), "utf8"); } catch (e) { if (e.code === "ENOENT") return false; throw e; }
  return toml.split(/^(?=[ \t]*\[)/m).some(table => {
    if (!new RegExp(`^[ \\t]*\\[mcp_servers\\.("?)${name.replaceAll(".", "\\.")}\\1\\]`).test(table)) return false;
    const script = table.match(/"([^"\n]*import-codex-mcp\.py)"/)?.[1];
    if (!script || !table.includes('"--run"')) return false; // Codex's own entry, not a synced one
    try { return !fs.readFileSync(script, "utf8").includes(".mcp-share"); } catch { return true; }
  });
}

// Through the service, as a session would: it starts, lists its tools and reads its own config.
async function healthy(a, name, { switchTool, checkTool, tools }) {
  let sid, id = 0;
  const ask = async (method, params, step = method) => {
    const r = await request(a.port, a.token, name, { sid, body: { id: ++id, method, params } }).catch(() => ({}));
    sid ??= r.sid;
    if (!r.result) throw new Error(`${name}: ${step} failed; see ${DIR}/adapter.log`);
    return r.result;
  };
  try {
    await ask("initialize", {});
    const found = [];
    let cursor;
    do { const r = await ask("tools/list", { cursor }); found.push(...(r.tools ?? []).map(t => t.name)); cursor = r.nextCursor; } while (cursor);
    if (!found.length) throw new Error(`${name}: tools/list is empty`);
    // a wrapper script, or a --readOnly that never reached the server, does not show in the entry
    if (found.some(t => /^(delete-many|drop-(database|collection|index))$/.test(t))) throw new Error(`${name}: ${CAN_WRITE}`);
    const missing = [switchTool, checkTool, ...Object.keys(tools ?? {})].find(t => t && !found.includes(t));
    if (missing) throw new Error(`${name}: has no tool ${missing}`);
    if (checkTool) {
      const step = `the check tool ${checkTool}`, r = await ask("tools/call", { name: checkTool, arguments: {} }, step);
      // some servers answer "No connections found" without an error when they cannot read their config
      if (r.isError || /^No \w+ found/.test(r.content?.[0]?.text)) throw new Error(`${name}: ${step} failed; see ${DIR}/adapter.log`);
    }
    return found.length;
  } finally { if (sid) await request(a.port, a.token, name, { method: "DELETE", sid }).catch(() => {}); }
}

async function add(name, o) {
  if (o.checked) lock(); // before anything is read
  if (!fs.existsSync(INSTALLED)) throw new Error("not installed: run node install.mjs --apply first");
  const file = fs.realpathSync(MCP), text = fs.readFileSync(file, "utf8"), installedText = fs.readFileSync(INSTALLED, "utf8");
  const config = parse(CONFIG), installed = parse(INSTALLED, installedText);
  const stdio = movable(name, parse(file, text).mcpServers?.[name], config.port);
  const { timeoutMs, tools, longest } = limits(o), url = `http://127.0.0.1:${config.port}/${name}`;
  const server = { shared: true, stdio, timeoutMs, switchTool: o["switch-tool"], checkTool: o["check-tool"], tools: Object.keys(tools).length ? tools : undefined };
  console.log(`${o.checked ? "sharing" : "would share"}: ${name} at ${url}, limit ${timeoutMs / 1000} s${Object.entries(tools).map(([t, l]) => `, ${t} ${l.timeoutArg ? `waits up to ${l.timeoutMs / 1000} s (${l.timeoutArg})` : `${l.timeoutMs / 1000} s`}`).join("")}`);
  console.log(`switch tool: ${server.switchTool ?? "none"}, check tool: ${server.checkTool ?? "none (nothing proves that the server read its own config)"}`);
  const broken = codexBreaks(name);
  if (broken) console.log(`warning: Codex would lose ${name}: its sync script cannot start http entries and does not read ${DIR} yet`);
  if (!o.checked) return console.log(`dry run: nothing was written.\n${QUESTIONS}`);
  if (broken && !o["allow-codex-break"]) throw new Error("not added: change the Codex sync script first, or add --allow-codex-break");

  const a = api(), [from, to] = span(text, name);
  const next = splice(text, name, format(text, name, { type: "http", url, headers: { Authorization: "Bearer " + a.token }, timeout: longest + MARGIN_MS }));
  const backup = path.join(DIR, `mcp.json.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  write(backup, text);
  console.log("backup:", backup);
  try {
    write(CONFIG, JSON.stringify({ ...config, servers: { ...config.servers, [name]: server } }, null, 2) + "\n");
    const r = await reload(a, name);
    if (r.status === 404) throw new Error(`the service runs older code: restart it once with launchctl kill SIGTERM ${service}`);
    if (r.status !== 200) throw new Error(r.error ?? `the service failed with HTTP ${r.status}`);
    console.log(`healthy: ${name} (${await healthy(a, name, server)} tools)`);
    write(INSTALLED, JSON.stringify({ entries: { ...installed.entries, [name]: { url, before: text.slice(from, to) } } }));
    // ~/.mcp.json changes last, so no session ever sees an entry that does not answer
    if (fs.readFileSync(file, "utf8") !== text) throw new Error(`${MCP} changed while adding`);
    write(file, next);
  } catch (e) {
    const now = parse(CONFIG); // only this entry goes back: another one may have been edited meanwhile
    write(CONFIG, JSON.stringify({ ...now, servers: { ...now.servers, [name]: config.servers[name] } }, null, 2) + "\n"); write(INSTALLED, installedText);
    await reload(a, name).catch(() => {}); // drops it from the service again
    throw new Error(`${e.message}\nundone; ${MCP} is unchanged`);
  }
  console.log(`added: ${name}. New Claude Code sessions use the shared server; running ones keep their own copy.`);
}

async function remove(name) {
  lock();
  if (!fs.existsSync(INSTALLED)) throw new Error("not installed");
  const config = parse(CONFIG), installed = parse(INSTALLED), a = api();
  if (!Object.hasOwn(config.servers, name) && !Object.hasOwn(installed.entries, name)) throw new Error(`${name}: not shared`);
  if (Object.hasOwn(installed.entries, name)) { // ~/.mcp.json first: until it has the entry again, config.json is where it lives
    const file = fs.realpathSync(MCP), text = fs.readFileSync(file, "utf8"), next = restore(file, text, installed.entries, config.servers, [name]);
    if (next !== text) { if (fs.readFileSync(file, "utf8") !== text) throw new Error(`${MCP} changed while removing: run it again`); write(file, next); }
  }
  delete config.servers[name]; delete installed.entries[name];
  write(CONFIG, JSON.stringify(config, null, 2) + "\n"); write(INSTALLED, JSON.stringify(installed));
  const r = await reload(a, name).catch(() => ({})); // 404: the service never loaded it
  if (r.status !== 200 && r.status !== 404) console.log(`warning: the service did not drop it now; it does when it restarts: launchctl kill SIGTERM ${service}`);
  console.log(`removed: ${name}. Sessions that are open now lose this server until they restart.`);
}

async function main() {
  const flag = { type: "boolean" }, one = { type: "string" }, many = { type: "string", multiple: true };
  let parsed;
  try { parsed = parseArgs({ allowPositionals: true, options: { checked: flag, "allow-codex-break": flag, "switch-tool": one, "check-tool": one, timeout: one, "tool-timeout": many, "wait-tool": many } }); } catch { throw new Error(USAGE); }
  const { values, positionals: [command, name, ...rest] } = parsed;
  if (rest.length || (command !== "add" && Object.keys(values).length) || (command === "status" ? name : !name)) throw new Error(USAGE);
  if (command === "add") return add(name, values);
  if (command === "remove") return remove(name);
  if (command === "status") {
    const a = api(), r = await call(a, "_status", { method: "GET" });
    if (r.status !== 200) throw new Error(`failed with HTTP ${r.status}`);
    console.log(`up on port ${a.port}`); for (const [n, s] of Object.entries(r.servers)) console.log(`${n}: ${s.copies} running copies, ${s.calls} calls in flight`);
  } else if (command === "reload") {
    const r = await reload(api(), name);
    if (r.status !== 200) throw new Error(r.status === 404 ? `no such server: ${name}` : r.error ?? `failed with HTTP ${r.status}`);
    console.log("reloaded:", name);
  } else throw new Error(USAGE);
}

try { await main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
