// Limits, cancel, cap, health, config check, reload, process groups and stop, against fake.mjs only.
import { spawn } from "node:child_process"; import fs from "node:fs"; import http from "node:http"; import assert from "node:assert";
const P = 38953, T = "t" + Math.random(), C = "limits.json", LOG = "limits.log";
const put = (f, text) => fs.writeFileSync(f, text, { mode: 0o600 }); put("limits.token", T);
const s = { shared: true, command: "node", args: ["fake.mjs"], env: { LOG } }, sh = { ...s, shared: true, switchTool: "use_connection" };
put(C, JSON.stringify({ port: P, tokenFile: "limits.token", drainMs: 800, servers: {
  lim: { ...sh, timeoutMs: 600, slowMs: 150, pingMs: 250, graceMs: 300, maxCalls: 4, queueMs: 400, tools: { write_long: { timeoutMs: 1500 }, wait_for_build: { timeoutArg: "timeout_s" }, wait_capped: { timeoutArg: "timeout_s", timeoutMs: 400 } } },
  bulk: { ...sh, maxCalls: 3 }, bulk2: { ...sh, env: { LOG, VERSION: "a\u2028b" } }, other: { ...s, shared: true } } }));
for (const f of [LOG, C + ".state"]) fs.rmSync(f, { force: true }); fs.writeFileSync(LOG, "");
const a = spawn("node", ["adapter.mjs", C], { stdio: ["ignore", "pipe", "inherit"] }); let logged = ""; a.stdout.on("data", d => logged += d); await new Promise(r => a.stdout.once("data", r)); process.on("exit", () => a.kill());
const sleep = ms => new Promise(r => setTimeout(r, ms));
const req = async (path, sid, m, method = "POST") => { const r = await fetch(`http://127.0.0.1:${P}/${path}`, { method, headers: { authorization: "Bearer " + T, ...(sid ? { "mcp-session-id": sid } : {}) }, ...(m ? { body: JSON.stringify({ jsonrpc: "2.0", ...m }) } : {}) }); const t = await r.text(); return { s: r.status, sid: r.headers.get("mcp-session-id"), ...(t ? JSON.parse(t) : {}) }; };
const open = async name => { const sid = (await req(name, null, { id: 1, method: "initialize", params: {} })).sid; let n = 1;
  return { sid, name, call(tool, args = {}, id = ++n) { return req(name, sid, { id, method: "tools/call", params: { name: tool, arguments: args } }); } }; };
const count = line => fs.readFileSync(LOG, "utf8").split("\n").filter(l => l === line).length;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const msg = r => r.error?.message || "", pid = async x => (await x.call("read", { ms: 0 })).result.pid;
const ok = t => console.log("ok", t);

const gone = async p => { for (let i = 0; i < 80 && alive(p); i++) await sleep(50); return !alive(p); };
{ const base = JSON.parse(fs.readFileSync(C));
  put("refuse.json", JSON.stringify({ ...base, port: P + 1, servers: { ...base.servers, loner: { command: "node", args: ["fake.mjs"] } } }));
  const b = spawn("node", ["adapter.mjs", "refuse.json"], { stdio: ["ignore", "ignore", "pipe"] }); let e = ""; b.stderr.on("data", d => e += d);
  assert.equal(await new Promise(r => b.on("close", r)), 1); assert(/server "loner": needs shared:true/.test(e), e); fs.rmSync("refuse.json"); ok("config: an entry without shared:true stops the start and is named"); }

{ const good = fs.readFileSync(C, "utf8"), x = await open("other"), p1 = await pid(x), v = async () => (await x.call("read", { ms: 0 })).result.v;
  const reload = () => req("_reload/other", null, {}), edit = f => { const c = JSON.parse(good); f(c.servers.other); fs.writeFileSync(C, JSON.stringify(c)); };
  for (const [what, f] of [["bad JSON", () => fs.writeFileSync(C, "{oops")], ["no shared", () => edit(o => delete o.shared)], ["no such program", () => edit(o => o.command = "/nope")], ["exits at start", () => edit(o => o.args = ["-e", "process.exit(3)"])]]) {
    f(); const r = await reload(); assert(r.s === 500 && r.error, what + " " + r.s); assert.equal(await pid(x), p1, what); }
  edit(o => o.env.VERSION = "2"); assert.equal(await v(), undefined); assert.equal((await reload()).s, 200); assert.equal(await v(), "2"); assert(await gone(p1));
  fs.writeFileSync(C, good); assert.equal((await reload()).s, 200);
  ok("reload re-reads the entry; bad JSON, no shared, missing program and a crash at start all keep the running copy and return an error"); }

{ const x = await open("other"), kid = async () => (await x.call("child")).result.child;
  const a1 = await kid(); assert(alive(a1)); await req("_reload/other", null, {}); assert(await gone(a1), "grandchild after reload");
  const a2 = await kid(); await x.call("crash"); assert(await gone(a2), "grandchild after crash"); ok("process group: grandchildren that ignore SIGTERM die on reload and on a crash of the copy"); }

{ const x = await open("bulk2"), raw = (...parts) => new Promise((resolve, reject) => { const q = http.request(`http://127.0.0.1:${P}/bulk2`, { method: "POST", headers: { authorization: "Bearer " + T, "mcp-session-id": x.sid } }, async r => { let b = ""; for await (const d of r.setEncoding("utf8")) b += d; resolve({ s: r.statusCode, ...(b ? JSON.parse(b) : {}) }); });
    q.on("error", reject); (async () => { for (const p of parts) { q.write(p); await sleep(50); } q.end(); })(); });
  assert.equal((await x.call("read", { ms: 0 })).result.v, "a\u2028b");
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read", arguments: { ms: 0, x: "₹" } } })), cut = body.indexOf("₹") + 1;
  assert.equal((await raw(body.subarray(0, cut), body.subarray(cut))).result.echo, "₹"); assert.equal((await raw("null")).s, 400); assert.equal((await raw('{"id":1,"method":"tools/call"}')).s, 400);
  fs.mkdirSync(C + ".state.tmp"); assert((await x.call("read", { ms: 0 })).result); assert(!fs.existsSync(C + ".state")); fs.rmdirSync(C + ".state.tmp"); await x.call("read", { ms: 0 }); assert(fs.existsSync(C + ".state"));
  ok("text: U+2028 in an answer, a character split over two packets, a body of null, a call without a tool name; a state file that cannot be written costs no answer"); }

{ const x = await open("other"), ask = async method => (await x.call("ask", { method, x: "private" })).result.answer;
  for (const method of ["elicitation/create", "elicitation/create", "sampling/createMessage", "roots/list"]) assert.equal(await ask(method), -32601);
  assert.deepEqual(await ask("ping"), {}); assert.equal(logged.split("elicitation/create refused").length, 2, logged); assert(!logged.includes("private") && !logged.includes("ping"));
  ok("a server's request to the client gets an error and is logged once by name; its ping is answered"); }

const l = await open("lim"), m = await open("lim"), p0 = await pid(l);
{ const [r, w, long, b, bt] = await Promise.all([l.call("read", { ms: 900 }), l.call("write", { ms: 900, id: "t1" }), l.call("write_long", { ms: 1000, id: "t2" }),
    l.call("wait_for_build", { timeout_s: 1, ms: 1000 }), l.call("wait_for_build", { timeout_s: 0.3, ms: 3000, id: "t3" })]);
  assert(/timed out \(no answer in 600/.test(msg(r)), msg(r)); assert(/result unknown, check before retrying/.test(msg(w)), msg(w));
  assert(long.result && b.result && /no answer in 600 ms/.test(msg(bt)), msg(bt)); assert.equal(count("C t1") + count("C t3"), 2); assert.equal(count("W t1"), 1);
  assert.equal(await pid(l), p0); ok("limits: read 'timed out', write 'result unknown', per-tool and timeout_s+grace honoured, server cancelled, healthy copy kept"); }

{ const [within, past] = await Promise.all([l.call("wait_capped", { timeout_s: 0.4, ms: 600 }), l.call("wait_capped", { timeout_s: 60, ms: 1500 })]);
  assert(within.result && /no answer in 700 ms/.test(msg(past)), msg(past)); ok("a waiting tool cannot wait past the longest wait set for it"); }

{ const x = l.call("write", { ms: 400, id: "cx" }, 77), y = m.call("write", { ms: 400, id: "cy" }, 77); await sleep(100);
  await req("lim", l.sid, { method: "notifications/cancelled", params: { requestId: 77 } }); const [rx, ry] = await Promise.all([x, y]);
  assert(/cancelled by caller/.test(msg(rx)) && ry.result); assert.equal(count("C cx"), 1); assert.equal(count("C cy"), 0); ok("cancel: same request id in two sessions, only the sender's call is cancelled"); }

{ const busy = [0, 1, 2, 3].map(i => l.call("write_long", { ms: 800, id: "cap" + i })); await sleep(50);
  const t0 = Date.now(), waiting = l.call("wait_for_build", { timeout_s: 1, ms: 10 }), over = [l.call("write", { ms: 10, id: "over" }), l.call("write", { ms: 10, id: "queuedCancel" }, 88)];
  assert((await waiting).result && Date.now() - t0 < 200); await req("lim", l.sid, { method: "notifications/cancelled", params: { requestId: 88 } });
  const [o, q] = await Promise.all(over); assert(/not sent: server is busy/.test(msg(o)), msg(o)); assert(/not sent: cancelled/.test(msg(q)), msg(q));
  assert((await Promise.all(busy)).every(r => r.result)); assert.equal(count("W over") + count("W queuedCancel"), 0); assert((await l.call("write", { ms: 10 })).result);
  ok("cap: 4 run, the 5th fails 'not sent' after the queue wait, waiting tool bypasses, queued call can be cancelled"); }

{ const o = await open("other"); await pid(o); const inflight = l.call("write_long", { ms: 1400, id: "h1" }); await sleep(30);
  const st = l.call("stuck", { id: "h2" }); await sleep(30); const t0 = Date.now(); assert((await o.call("read", { ms: 10 })).result); const other = Date.now() - t0;
  const [i, k] = await Promise.all([inflight, st]); assert(/result unknown.*stopped answering/.test(msg(i)), msg(i)); assert(msg(k).includes("result unknown"));
  const p1 = await pid(l); assert(p1 !== p0 && other < 200); await sleep(2200); assert(!alive(p0)); assert.equal(count("W h1") + count("W h2"), 2);
  ok(`health: stuck copy replaced and killed, its calls 'result unknown', other server answered in ${other} ms`); }

const mixed = async (tag, ms) => { const ss = [];
  for (const [name, env] of [["bulk", "local"], ["bulk", "beta"], ["bulk2", "local"], ["bulk2", "beta"], ["bulk", null]]) { const x = await open(name); if (env) await x.call("use_connection", { name: env }); ss.push({ x, env: env || "default" }); }
  return { ss, run: () => Array.from({ length: 50 }, (_, i) => { const { x, env } = ss[i % 5], id = tag + i, tool = i % 2 ? "write" : "read";
    return x.call(tool, { id, ms: ms(i), x: id }).then(r => ({ r, id, env, tool }), e => ({ lost: String(e.cause?.code || e), id })); }) }; };

{ const { ss, run } = await mixed("r", i => 50 + i * 7), before = await Promise.all(ss.map(v => pid(v.x))), all = run(); await sleep(150);
  for (const n of ["bulk", "bulk2"]) assert.equal((await req("_reload/" + n, null, {})).s, 200);
  const after = await Promise.all(ss.map(v => pid(v.x))), res = await Promise.all(all);
  const bad = res.filter(v => v.lost || !v.r.result || v.r.result.env !== v.env || v.r.result.echo !== v.id);
  assert.equal(bad.length, 0, JSON.stringify(bad.slice(0, 3))); assert(res.filter(v => v.tool === "write").every(v => count("W " + v.id) === 1));
  assert(after.every((p, i) => p !== before[i])); await sleep(200); assert(!before.some(alive));
  ok("reload mid 50 calls: 50 answers, right environment, each write once, new calls on new copies, old ones exited"); }

{ const { ss, run } = await mixed("s", i => i % 3 ? 100 + i * 5 : 3000), z = await open("lim"), grandchild = (await ss[0].x.call("child")).result.child, pids = await Promise.all(ss.map(v => pid(v.x))), all = run();
  const st = z.call("stuck", { id: "stuckstop" }); await sleep(200); const t0 = Date.now(), exit = new Promise(r => a.on("exit", r)); a.kill("SIGTERM"); await sleep(100);
  const late = await ss[0].x.call("write", { id: "late" }); assert.equal((await req("_reload/other", null, {})).s, 503); const res = await Promise.all(all), k = await st; const code = await exit, took = Date.now() - t0;
  assert(/not sent: adapter is stopping/.test(msg(late)) && count("W late") === 0); assert.equal(res.filter(v => v.lost).length, 0, JSON.stringify(res.filter(v => v.lost).slice(0, 3))); assert(msg(k));
  const tally = { ok: 0, unknownOrTimedOut: 0, notSent: 0 };
  for (const v of res) { const n = count("W " + v.id); assert(n <= 1);
    if (v.r.result) { tally.ok++; if (v.tool === "write") assert.equal(n, 1); }
    else if (/not sent/.test(msg(v.r))) { tally.notSent++; assert.equal(n, 0); }
    else { tally.unknownOrTimedOut++; assert(msg(v.r).includes(v.tool === "read" ? "timed out" : "result unknown"), msg(v.r)); } }
  await sleep(100); assert(code === 0 && !pids.some(alive)); assert(await gone(grandchild), "grandchild after stop"); assert(tally.notSent > 0, "queued at stop");
  ok(`SIGTERM mid 50 calls: all answered ${JSON.stringify(tally)}, each write at most once, new call refused, exit 0 in ${took} ms, no copies or grandchildren left`); }
for (const f of [LOG, C, C + ".state", "limits.token"]) fs.rmSync(f);
