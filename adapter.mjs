// Shares stdio MCP servers over HTTP. No dependencies.
// Config (argv[2]): {port, tokenFile, drainMs?, servers:{name:{shared:true, command, args?, env?, cwd? (or these four in stdio:{}), switchTool?, timeoutMs?,
//   tools?:{tool:{timeoutMs?, timeoutArg?}}, graceMs?, maxCalls?, queueMs?, slowMs?, pingMs?}}}
// timeoutArg names the argument (in seconds) of a tool that waits as long as the caller asks; its timeoutMs is then the longest wait.
// Only for servers that are safe to share: an entry without shared:true stops the start (leave that server in ~/.mcp.json).
// Deliberately left out: server notifications, progress, and server-to-client requests (sampling, roots, elicitation).
// Such a request gets an error, but a server that first checks for client support skips the question and runs the call: keep it out (SHARING.md).
// switchTool changes server-wide state (use_connection): shared copies are split by its arguments, and each session's
// choice is saved to <config>.state (0600) and replayed on every new copy, so a restart or reload keeps it.
// Reload one server: POST /_reload/<name> with the token re-reads its config entry; a broken one changes nothing.
// A new entry is added that way and a removed one is dropped, without touching the other servers.
// The config and token files must be closed to group and others. GET /_status with the token lists copies and calls.
// Logs name servers and fixed reasons only, never arguments, answers or error texts; a log file over 1 MB is emptied.
// SIGTERM drains, then exits. Every copy is its own process group and is stopped as a group. Nothing is ever retried.
import http from "node:http"; import fs from "node:fs"; import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto"; import { isDeepStrictEqual } from "node:util";
process.on("uncaughtException", e => { // an error text can quote config values, so only its code and place are logged
  console.error(["crash: " + (e.code ?? e.name), ...String(e.stack).split("\n").filter(l => l.startsWith("    at "))].join("\n")); process.exit(1); });
const trim = () => { for (const fd of [1, 2]) { const f = fs.fstatSync(fd); if (f.isFile() && f.size > 1e6) fs.ftruncateSync(fd, 0); } };
const log = line => console.log(new Date().toISOString(), line);
trim();
function secret(file) { if (fs.statSync(file).mode & 0o077) throw new Error(`${file}: group or others have access, run chmod 600`); return fs.readFileSync(file, "utf8"); }
const load = () => { const text = secret(process.argv[2]); try { return JSON.parse(text); } catch { throw new Error("config is not valid JSON"); } };
function check(name, s) { s = { ...s, ...s?.stdio }; const bad = s.shared !== true ? "needs shared:true" : typeof s.command !== "string" ? "needs a command" : s.args && !Array.isArray(s.args) ? "args must be a list" : "";
  if (bad) throw new Error(`server "${name}": ${bad}`); return s; }
let cfg, TOKEN;
try { cfg = load(); for (const [name, s] of Object.entries(cfg.servers)) cfg.servers[name] = check(name, s);
  TOKEN = secret(cfg.tokenFile).trim(); if (!TOKEN) throw new Error("no token"); } catch (e) { console.error(e.message); process.exit(1); }
const INIT = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "adapter", version: "1" } };
const err = message => ({ error: { code: -32000, message } }), notSent = why => err(`not sent: ${why}. Nothing was run.`);
const failed = r => r.error || r.result?.isError;
const pool = new Map(), live = new Set(), calls = new Map(); // calls: session+request id -> the caller's cancel handle
const refused = new Set(); let stopping = false, active = 0;
process.on("exit", () => { for (const c of live) c.signal("SIGKILL"); }); // a crash must not leave copies behind

class Copy {
  constructor(name, key, s = cfg.servers[name]) { this.s = s; Object.assign(this, { name, wait: new Map(), queue: [], readOnly: new Set(), n: 0, users: 0, running: 0 });
    this.p = spawn(s.command, s.args || [], { cwd: s.cwd, env: { ...process.env, ...s.env }, stdio: ["pipe", "pipe", "ignore"], detached: true }); live.add(this);
    let rest = ""; this.p.stdout.setEncoding("utf8").on("data", d => { rest += d; if (!d.includes("\n")) return; // not readline: it also splits at U+2028, which JSON allows in a string
      const lines = rest.split("\n"); rest = lines.pop(); for (const l of lines) { let m; try { m = JSON.parse(l); } catch { continue; } if (m?.method) this.refuse(m); else if (m) this.wait.get(m.id)?.done(m); } });
    this.p.on("exit", () => this.die("MCP server exited")); this.p.on("error", () => this.die("MCP server did not start")); this.p.stdin.on("error", () => {});
    this.ready = this.start();
    if (key) this.switched = this.ready.then(() => this.send("tools/call", { name: s.switchTool, arguments: JSON.parse(key) })); }
  refuse(m) { if (m.id === undefined) return; if (m.method === "ping") return this.write({ id: m.id, result: {} });
    const method = String(m.method).replace(/[^\w/]/g, "").slice(0, 50), seen = `${this.name}: ${method}`;
    if (!refused.has(seen)) { refused.add(seen); log(`${seen} refused: the service cannot pass a server's request to a client`); }
    this.write({ id: m.id, error: { code: -32601, message: `${method} is not supported by the shared service` } }); }
  async start() { const init = await this.send("initialize", INIT); if (init.error) { this.die("initialize failed"); return init; }
    this.write({ method: "notifications/initialized" });
    let cursor; do { const r = (await this.send("tools/list", { cursor })).result; // which tools only read
      for (const t of r?.tools || []) if (t.annotations?.readOnlyHint === true) this.readOnly.add(t.name); cursor = r?.nextCursor; } while (cursor);
    return init; }
  write(m) { if (!this.dead) this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n"); }
  send(method, params, { ms = this.s.timeoutMs ?? 3e5, call, ping } = {}) {
    if (this.dead) return Promise.resolve(notSent(this.dead));
    const id = ++this.n, tool = method === "tools/call" ? params.name : "";
    const lost = why => ({ ...err(`${this.name}${tool && "." + tool}: ${!tool || this.readOnly.has(tool) ? "timed out" : "result unknown, check before retrying"} (${why})`), lost: true });
    return new Promise(resolve => {
      const done = r => { clearTimeout(limit); clearTimeout(slow); this.wait.delete(id); resolve(r); };
      const abort = why => { if (!ping) this.write({ method: "notifications/cancelled", params: { requestId: id, reason: why } }); done(lost(why)); };
      const limit = setTimeout(() => { abort(`no answer in ${ms} ms`); if (!ping) this.check(); }, Math.min(ms, 2 ** 31 - 1));
      const slow = ping ? undefined : setTimeout(() => this.check(), this.s.slowMs ?? 3e4);
      this.wait.set(id, { done, die: why => done(lost(why)) }); if (call) call.cancel = () => abort("cancelled by caller");
      this.write({ id, method, params }); }); }
  async check() { if (this.checking || this.dead) return; this.checking = true; // any answer to a ping, even an error, means alive
    const r = await this.send("ping", {}, { ms: this.s.pingMs ?? 3e4, ping: true }); this.checking = false; if (r.lost) this.die("MCP server stopped answering"); }
  slot(call) { if (this.running < (this.s.maxCalls ?? 10)) { this.running++; return; }
    return new Promise(resolve => { const leave = why => { clearTimeout(t); this.queue.splice(this.queue.indexOf(leave), 1); resolve(why); };
      const t = setTimeout(() => leave("server is busy"), this.s.queueMs ?? 3e4); call.cancel = () => leave("cancelled by caller"); this.queue.push(leave); }); }
  release() { if (this.queue.length) this.queue[0](); else this.running--; } // the next in line takes over the slot
  forget() { for (const [k, c] of pool) if (c === this) pool.delete(k); }
  retire() { this.forget(); this.retired = true; if (!this.users) this.die("closed"); }
  die(why) { if (this.dead) return; this.dead = why; this.forget();
    if (why !== "closed" && why !== "adapter stopping") log(`${this.name}: copy stopped: ${why}`);
    for (const w of this.wait.values()) w.die(why); while (this.queue.length) this.queue[0](why);
    this.signal("SIGTERM"); setTimeout(() => { this.signal("SIGKILL"); live.delete(this); }, 2000).unref(); }
  signal(sig) { try { return process.kill(-this.p.pid, sig); } catch { return false; } } // the whole group; false once it is empty
}
function copy(k, name, key) { let c = pool.get(k); if (!c || c.dead) pool.set(k, c = new Copy(name, key)); return c; }
const retire = name => { for (const old of [...pool.values()]) if (old.name === name) old.retire(); };
async function reload(name) { const entry = () => { const all = load().servers; if (!all) throw new Error("config has no servers"); return Object.hasOwn(all, name) ? all[name] : undefined; }, now = entry();
  if (now === undefined) { if (!Object.hasOwn(cfg.servers, name)) throw Object.assign(new Error(`server "${name}": no such server`), { status: 404 });
    retire(name); delete cfg.servers[name]; return log(`${name}: removed`); }
  const s = check(name, now), c = new Copy(name, "", s); // start it before letting the old one go
  try { if ((await c.ready).error) throw new Error(`server "${name}": the new copy did not start`);
    if (!isDeepStrictEqual(entry(), now)) throw new Error(`server "${name}": its entry changed while the new copy started`); // an add that gave up, or a newer reload
  } catch (e) { c.die("reload failed"); throw e; }
  retire(name);
  cfg.servers[name] = s; pool.set(`${name}\0`, c); log(`${name}: reloaded`); }

const STATE = process.argv[2] + ".state", TTL = 864e5;
// Claude Code answers a 404 with a new session and says nothing, so a session that chose an environment is kept for 30 days, also while its server is removed.
const expired = s => Date.now() - s.used > (s.key ? 30 * TTL : TTL);
let saved = []; try { saved = JSON.parse(fs.readFileSync(STATE)); } catch (e) { if (e instanceof SyntaxError) log("state file unreadable, sessions start again"); else if (e.code !== "ENOENT") throw e; }
const sessions = new Map(saved);
function save() { for (const [id, s] of sessions) if (expired(s)) sessions.delete(id);
  try { fs.writeFileSync(STATE + ".tmp", JSON.stringify([...sessions]), { mode: 0o600 }); fs.renameSync(STATE + ".tmp", STATE); }
  catch (e) { log(`state not saved: ${e.code}`); fs.rmSync(STATE, { force: true }); } } // an old state would bring back an old environment after a restart
save(); setInterval(() => { save(); trim(); }, 6e5).unref();

async function handle(name, ses, m, call) {
  if (m.method === "ping") return { result: {} };
  const s = cfg.servers[name], tool = m.method === "tools/call" ? m.params?.name : undefined;
  const switching = s.switchTool && tool === s.switchTool, choice = switching ? JSON.stringify(m.params.arguments || {}) : ses.key;
  const catalogue = m.method === "initialize" || m.method === "tools/list"; // the same in every environment
  if (!catalogue && ses.key && !s.switchTool) return notSent(`this session chose ${ses.key}, but ${name} is now shared without a switch tool. Ask the user to remove it and add it again with --switch-tool, or to restart this session, which puts it on the default environment`);
  const key = catalogue ? "" : choice;
  const c = copy(`${name}\0${key}`, name, key);
  c.users++;
  try {
    const init = await c.ready; if (init.error) return notSent(`${name} did not start`);
    if (c.switched && !catalogue) { const r = await c.switched;
      if (failed(r)) { c.die("switch failed"); return switching ? r : err(`${name}: could not restore environment ${key}. Nothing was run. Call ${s.switchTool} to pick an environment.`); }
      if (switching) { ses.key = choice; return r; } }
    if (m.method === "initialize") return init;
    if (call.cancelled) return notSent("cancelled by caller");
    const t = s.tools?.[tool], wait = t?.timeoutArg && Number(m.params.arguments?.[t.timeoutArg]);
    const ms = wait > 0 ? Math.min(wait * 1000, t.timeoutMs ?? Infinity) + (s.graceMs ?? 3e4) : t?.timeoutMs ?? s.timeoutMs;
    const capped = tool !== undefined && !t?.timeoutArg; // waiting tools do not take a slot
    if (capped) { const why = await c.slot(call); if (why) return notSent(why); }
    try { return await c.send(m.method, m.params, { ms, call }); }
    finally { if (capped) c.release(); }
  } finally { c.users--; if (c.retired && !c.users) c.die("closed"); }
}

const auth = h => { const a = Buffer.from(h || ""), b = Buffer.from("Bearer " + TOKEN); return a.length === b.length && timingSafeEqual(a, b); };
http.createServer((q, s) => { const out = (c, o, h = {}) => { s.writeHead(c, { "content-type": "application/json", ...h }); s.end(o ? JSON.stringify(o) : ""); };
  if (q.headers.origin) return out(403); if (!auth(q.headers.authorization)) return out(401);
  const [, name, target] = q.url.split("/");
  if (name === "_status") return out(200, { servers: Object.fromEntries(Object.keys(cfg.servers).map(n => { const c = [...live].filter(x => x.name === n && !x.dead);
    return [n, { copies: c.length, calls: c.reduce((sum, x) => sum + x.users, 0) }]; })) });
  if (name === "_reload") { if (q.method !== "POST" || !target) return out(404);
    if (stopping) return out(503, { error: "the service is restarting: try again" });
    return reload(target).then(() => out(200), e => out(e.status ?? 500, { error: e.message })); }
  const sid = q.headers["mcp-session-id"];
  if (q.method === "DELETE") { if (sessions.get(sid)?.name === name) { sessions.delete(sid); save(); } return out(200); }
  if (q.method !== "POST") return out(405);
  let b = ""; q.setEncoding("utf8").on("data", d => { b += d; if (b.length > 2e7) q.destroy(); }); q.on("end", async () => { let m; try { m = JSON.parse(b); } catch {} if (!m || (m.method === "tools/call" && typeof m.params?.name !== "string")) return out(400);
    const removed = !Object.hasOwn(cfg.servers, name); if (removed && m.method === "initialize") return out(404);
    let id = sid; if (m.method === "initialize" && !stopping) { id = randomUUID(); sessions.set(id, { name, key: "", used: Date.now() }); }
    const ses = sessions.get(id); if (!ses || ses.name !== name || expired(ses)) return out(stopping ? 503 : 404);
    ses.used = Date.now();
    if (m.method === "notifications/cancelled") { const x = calls.get(id + JSON.stringify(m.params?.requestId)); if (x) { x.cancelled = true; x.cancel?.(); } } // only this session's calls
    if (m.id === undefined || !m.method) return out(202);
    const reply = ({ result, error }) => out(200, { jsonrpc: "2.0", id: m.id, ...(error ? { error } : { result }) }, { "mcp-session-id": id });
    if (stopping) return reply(notSent("adapter is stopping"));
    if (removed) return reply(notSent(`${name} is no longer shared. It comes back when the user restarts this session${ses.key ? ", on its default environment" : ""}`));
    const k = id + JSON.stringify(m.id), call = {}; calls.set(k, call); active++; s.on("close", () => active--);
    const r = await handle(name, ses, m, call); calls.delete(k); save(); reply(r); });
}).listen(cfg.port, "127.0.0.1", () => console.log("up"));

async function stop() { if (stopping) return; stopping = true;
  const until = async (done, ms) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise(r => setTimeout(r, 20)); };
  await until(() => !active, cfg.drainMs ?? 3e4);
  for (const c of live) c.die("adapter stopping");
  await until(() => !active && ![...live].some(c => c.signal(0)), 1000); process.exit(0); }
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, stop); // the copies are in their own groups: no signal reaches them by itself
