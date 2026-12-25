// Install, add, remove, status, reload and uninstall in temporary HOME folders, with fake servers and a stub for launchctl.
import { spawn, spawnSync } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import assert from "node:assert";
const HERE = import.meta.dirname, PORT = 38954, TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-share-"));
const ok = t => console.log("ok", t), mode = f => fs.statSync(f).mode & 0o777, read = f => fs.readFileSync(f, "utf8"), json = f => JSON.parse(read(f));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// stub: bootstrap starts the plist's program with only the plist's environment, as launchd would
const STUB = path.join(TMP, "launchctl");
fs.writeFileSync(STUB, `#!${process.execPath}
const fs = require("fs"), { spawn } = require("child_process");
const [cmd, a, b] = process.argv.slice(2), pidFile = process.env.HOME + "/stub.pid";
const alive = () => { try { process.kill(Number(fs.readFileSync(pidFile)), 0); return true; } catch { return false; } };
if (process.env.STUB_FAIL === cmd) process.exit(5); // "late": bootout gives up waiting, as launchctl does while the service is still draining
if (cmd === "bootstrap") { const x = fs.readFileSync(b, "utf8"), strings = s => [...s.matchAll(/<string>(.*?)<\\/string>/g)].map(m => m[1]);
  const argv = strings(x.match(/<array>(.*?)<\\/array>/)[1]), out = fs.openSync(x.match(/StandardOutPath<\\/key><string>(.*?)</)[1], "a");
  const p = spawn(argv[0], argv.slice(1), { env: { HOME: process.env.HOME, PATH: x.match(/<key>PATH<\\/key><string>(.*?)</)[1] }, stdio: ["ignore", out, out], detached: true });
  p.unref(); fs.writeFileSync(pidFile, String(p.pid)); }
else if (!alive()) process.exit(3);
else if (cmd === "bootout") { process.kill(Number(fs.readFileSync(pidFile)), "SIGTERM"); if (process.env.STUB_FAIL === "late") process.exit(36); }
`, { mode: 0o755 });

const SECRET = "s3cr3t-do-not-print", FAKE = path.join(HERE, "fake.mjs"), CMD = "${cmd:print-the-password}";
const entry = (extra = {}) => ({ command: "node", args: [FAKE], env: { PASSWORD: SECRET }, ...extra });
const mongo = (...flags) => entry({ args: [FAKE, "mongodb-mcp-server", ...flags], env: { PASSWORD: SECRET, VERSION: CMD } });
// deliberately uneven formatting around the shared entries
const original = (eventengine = entry(), more = {}) => `{
  "other": {"keep":   [1, "a}b", {"c": "\\"{"}]},
  "mcpServers": {
    "untouched": { "command": "x", "env": {"K": "${SECRET}"} },
    "mongodb": ${JSON.stringify(entry(), null, 2).replaceAll("\n", "\n    ")},
    "graylog":   ${JSON.stringify(entry())},
    "eventengine": ${JSON.stringify(eventengine)}${Object.entries(more).map(([n, e]) => `,\n    "${n}": ${JSON.stringify(e)}`).join("")}
  }
}
`;
const SWITCH = ["--switch-tool", "use_connection", "--check-tool", "list_connections"];
function home(name, text = original()) {
  const HOME = path.join(TMP, name), mcp = path.join(HOME, ".mcp.json"), dir = path.join(HOME, ".mcp-share");
  fs.mkdirSync(HOME); fs.writeFileSync(mcp, text); fs.chmodSync(mcp, 0o644);
  const start = (script, args = [], env = {}) => { const p = spawn("node", [path.join(HERE, script), ...args], { env: { ...process.env, HOME, CODEX_HOME: "", MCP_SHARE_LAUNCHCTL: STUB, ...env } });
    let out = ""; for (const s of [p.stdout, p.stderr]) s.setEncoding("utf8").on("data", d => out += d);
    return { p, done: new Promise(r => p.on("close", code => { assert(!out.includes(SECRET), "secret printed by " + script); r({ code, out }); })) }; };
  const run = (...a) => start(...a).done;
  const h = { HOME, mcp, dir, start, run, plist: path.join(HOME, "Library/LaunchAgents/local.mcp-share.plist"),
    config: () => json(path.join(dir, "config.json")), token: () => read(path.join(dir, "token")),
    install: env => run("install.mjs", ["--apply", "--port", String(PORT)], env),
    add: (server, args = [], env) => run("ctl.mjs", ["add", server, "--checked", ...args], env),
    remove: server => run("ctl.mjs", ["remove", server]) };
  return h;
}
const down = () => fetch(`http://127.0.0.1:${PORT}/`).then(() => false, () => true);
const gone = async () => { for (let i = 0; i < 100 && !await down(); i++) await sleep(50); return down(); };
const leftovers = h => ["config.json", "token", "installed.json"].filter(f => fs.existsSync(path.join(h.dir, f)));
const good = async p => { const r = await p; assert.equal(r.code, 0, r.out); return r.out; };
const bad = async (p, want) => { const r = await p; assert(r.code === 1 && want.test(r.out), want + ": " + r.out); return r.out; };
// a client session on one shared server
async function session(h, name) {
  let id = 0, sid;
  const post = async (method, params) => { const r = await fetch(`http://127.0.0.1:${PORT}/${name}`, { method: "POST", headers: { authorization: "Bearer " + h.token(), ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    sid ??= r.headers.get("mcp-session-id"); return { status: r.status, ...(r.status === 200 ? await r.json() : {}) }; };
  await post("initialize", {});
  return { post, call: (tool, args = {}) => post("tools/call", { name: tool, arguments: args }) };
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

try {
  { const h = home("dry"); let r = await good(h.run("install.mjs", ["--port", String(PORT)])); assert(/would install.*\n.*dry run/.test(r), r); assert(!fs.existsSync(h.dir) && !fs.existsSync(h.plist));
    await bad(h.add("graylog"), /not installed/);
    await good(h.install()); const files = () => [read(h.mcp), ...["config.json", "installed.json"].map(f => read(path.join(h.dir, f))), fs.readdirSync(h.dir).join()], before = files();
    r = await good(h.run("ctl.mjs", ["add", "mongodb", "--tool-timeout", "read=900", "--wait-tool", "write=timeout_s:3600"]));
    assert(/would share: mongodb.*limit 300 s, read 900 s, write waits up to 3600 s/.test(r) && /dry run: nothing was written/.test(r) && /remember/.test(r) && /confirm/.test(r) && /production/.test(r) && /folder or shell environment/.test(r), r);
    assert.deepEqual(files(), before); assert.equal(read(h.mcp), original()); assert.equal(mode(h.mcp), 0o644);
    await bad(h.install(), /already installed/); await good(h.run("uninstall.mjs")); assert(await gone()); assert.equal(read(h.mcp), original());
    ok("without --apply or --checked nothing is written; add prints the questions"); }

  { const more = { extra: entry({ timeoutMs: 1 }), http: { type: "http", url: "http://example.invalid/" }, dollar: entry({ env: { A: "${HOME}" } }), rel: entry({ cwd: "x" }), inside: entry({ env: { A: "${cmd:echo ${HOME}}" } }),
      "mongo-rw": mongo(), "mongo-off": mongo("--readOnly", "false"), "mongo-eq": mongo("--readOnly=false"), "mongo-no": mongo("--readOnly", "--no-readOnly"), "a b": entry(), _status: entry() };
    const h = home("refused", original(entry(), more)); await good(h.install()); const config = read(path.join(h.dir, "config.json"));
    for (const [name, want] of [["nope", /not in/], ["extra", /has timeoutMs/], ["http", /not a plain stdio/], ["dollar", /would not expand/], ["rel", /cwd is relative/], ["inside", /would not expand/],
      ["mongo-rw", /can write.*confirm drops/], ["mongo-off", /can write/], ["mongo-eq", /can write/], ["mongo-no", /can write/], ["a b", /only letters/], ["_status", /only letters/]])
      for (const args of [[], ["--checked"]]) await bad(h.run("ctl.mjs", ["add", name, ...args]), want);
    for (const args of [["graylog", "--timeout", "x"], ["graylog", "--timeout", "Infinity"], ["graylog", "--tool-timeout", "read"], ["graylog", "--wait-tool", "read=5"], ["graylog", "--allow-lost-confirmation"], ["graylog", "eventengine"]]) await bad(h.run("ctl.mjs", ["add", ...args, "--checked"]), /usage/);
    assert.equal(read(h.mcp), original(entry(), more)); assert.equal(read(path.join(h.dir, "config.json")), config);
    await good(h.add("graylog")); await bad(h.add("graylog"), /already shared/); await good(h.run("uninstall.mjs")); assert(await gone());
    ok("refused with the reason: not plain stdio, ${...}, relative cwd, a MongoDB server that can write, already shared, bad options"); }

  { const h = home("codex"), script = path.join(h.HOME, "import-codex-mcp.py"), toml = path.join(h.HOME, ".codex/config.toml");
    fs.mkdirSync(path.dirname(toml)); fs.writeFileSync(script, "reads .mcp.json only");
    fs.writeFileSync(toml, `[mcp_servers.node_repl]\ncommand = "x"\n\n[mcp_servers.graylog]\ncommand = "python3"\nargs = ["${script}", "--run", "graylog"]\n[mcp_servers.graylog.tools.q]\nx = 1\n\n[mcp_servers."mongodb"]\ncommand = "own"\n`);
    await good(h.install());
    assert(/would lose graylog:/.test(await good(h.run("ctl.mjs", ["add", "graylog"])))); await bad(h.add("graylog"), /--allow-codex-break/); assert.equal(read(h.mcp), original());
    assert(!/would lose/.test(await good(h.add("mongodb")))); await good(h.add("graylog", ["--allow-codex-break"])); await good(h.remove("graylog"));
    fs.writeFileSync(script, 'SHARE = HOME / ".mcp-share/config.json"'); assert(!/would lose/.test(await good(h.add("graylog"))));
    await good(h.run("uninstall.mjs")); assert(await gone()); assert.equal(read(h.mcp), original());
    ok("codex: add refused while a synced entry would break, unless allowed or the script reads ~/.mcp-share"); }

  { const h = home("bootstrap-fails"); await bad(h.install({ STUB_FAIL: "bootstrap" }), /undone/); assert(!fs.existsSync(h.plist)); assert.deepEqual(leftovers(h), []); assert(await gone()); ok("a failed load undoes the install"); }

  { const work = path.join(TMP, "work"); fs.mkdirSync(work); fs.copyFileSync(FAKE, path.join(work, "only-here.mjs")); // found only from its cwd
    const cwd = { command: "node", args: ["only-here.mjs", "mongodb-mcp-server", "--readOnly"], cwd: work, env: { PASSWORD: SECRET, VERSION: CMD } };
    const exits = entry({ args: ["-e", "process.exit(3)"] }), noConfig = entry({ env: { NO_CONFIG: "1" } });
    const edits = entry({ args: ["-e", `const f = process.env.HOME + "/.mcp.json", fs = require("fs"); fs.appendFileSync(f, "\\n"); import(${JSON.stringify(FAKE)})`] });
    const wrapped = mongo("--readOnly", "--readOnly", "false"); wrapped.env.CAN_DROP = "1"; // the last flag wins; a wrapper script shows even less
    const late = entry({ args: ["-e", `setTimeout(() => import(${JSON.stringify(FAKE)}), 1500)`] });
    const text = original(entry(), { "mongo-ro": cwd, exits, noconfig: noConfig, edits, wrapped, late }), h = home("good", text);
    await good(h.install());
    let r = await good(h.add("graylog", SWITCH)); assert(/healthy: graylog \(4 tools\)/.test(r), r);
    const c = json(h.mcp).mcpServers, token = h.token();
    assert.deepEqual(c.graylog, { type: "http", url: `http://127.0.0.1:${PORT}/graylog`, headers: { Authorization: "Bearer " + token }, timeout: 360000 });
    assert.equal(mode(h.mcp), 0o600); assert.equal(mode(h.dir), 0o700); for (const f of fs.readdirSync(h.dir).filter(f => f !== "adapter.log")) assert.equal(mode(path.join(h.dir, f)), 0o600, f);
    const bak = fs.readdirSync(h.dir).find(f => f.startsWith("mcp.json.bak-")); assert.equal(read(path.join(h.dir, bak)), text);
    const p = read(h.plist); assert(p.includes(process.execPath) && /RunAtLoad<\/key><true/.test(p) && /KeepAlive<\/key><true/.test(p) && /ExitTimeOut<\/key><integer>45/.test(p)); assert(!p.includes(token) && !p.includes(SECRET));
    if (process.platform === "darwin") assert.equal(spawnSync("plutil", ["-lint", h.plist]).status, 0);
    ok("install then add: one entry replaced, 0600 everywhere, backup, plist without secrets, healthy");

    // C1: a session with a chosen environment and a slow call keeps both while another server is added
    const s = await session(h, "graylog"); await s.call("use_connection", { name: "beta" });
    const pid = (await s.call("read", { ms: 0 })).result.pid, pidFile = read(path.join(h.HOME, "stub.pid")), slow = s.call("read", { ms: 2500, x: "slow" });
    await sleep(100); let done = false; slow.then(() => done = true);
    await good(h.add("mongodb", ["--tool-timeout", "read=900", "--wait-tool", "write=timeout_s:3600", "--timeout", "100"])); assert(!done, "the slow call ended before the add");
    const answered = (await slow).result; assert.deepEqual([answered.echo, answered.env, answered.pid], ["slow", "beta", pid]);
    const after = (await s.call("read", { ms: 0 })).result; assert.deepEqual([after.env, after.pid], ["beta", pid]);
    assert.equal(h.token(), token); assert.equal(h.config().port, PORT); assert.equal(read(path.join(h.HOME, "stub.pid")), pidFile);
    assert.deepEqual(json(h.mcp).mcpServers.graylog, c.graylog); assert.equal(json(h.mcp).mcpServers.mongodb.timeout, 3690000);
    ok("add: no restart; another server keeps its process, session, environment and running call");

    assert.deepEqual(h.config().servers.mongodb, { shared: true, stdio: entry(), timeoutMs: 100000, tools: { read: { timeoutMs: 900000 }, write: { timeoutArg: "timeout_s", timeoutMs: 3600000 } } });
    assert.deepEqual(h.config().servers.graylog, { shared: true, stdio: entry(), timeoutMs: 300000, switchTool: "use_connection", checkTool: "list_connections" });
    await good(h.add("mongo-ro"));
    const m = await session(h, "mongo-ro"); assert.equal((await m.call("read", { ms: 0 })).result.v, CMD);
    ok("settings are data in config.json; a read-only MongoDB server with a cwd is shared and gets ${cmd:...} unchanged");

    const state = () => [read(h.mcp), read(path.join(h.dir, "config.json")), read(path.join(h.dir, "installed.json"))];
    for (const [name, args, want] of [["exits", [], /did not start/], ["noconfig", SWITCH, /noconfig: the check tool list_connections failed/], ["eventengine", ["--switch-tool", "use_server"], /has no tool use_server/],
      ["eventengine", ["--check-tool", "crash"], /has no tool crash/], ["eventengine", ["--tool-timeout", "raed=5"], /has no tool raed/], ["edits", [], /changed while adding/], ["wrapped", [], /can write.*confirm drops/]]) {
      const before = state(); await bad(h.add(name, args), want); const now = state();
      assert.deepEqual(now.slice(1), before.slice(1), name); assert.equal(now[0], name === "edits" ? before[0] + "\n" : before[0], name);
      if (name === "edits") fs.writeFileSync(h.mcp, before[0]);
      assert(!(await good(h.run("ctl.mjs", ["status"]))).includes(name + ":"), name); assert.equal((await s.call("read", { ms: 0 })).result.pid, pid);
    }
    ok("a server that does not start, fails its check or lacks a named tool, or an edit of ~/.mcp.json meanwhile: nothing changes, others keep running");

    const cfgFile = path.join(h.dir, "config.json"), edit = change => { const c = json(cfgFile); change(c.servers); fs.writeFileSync(cfgFile, JSON.stringify(c, null, 2) + "\n"); };
    const failing = h.add("late", ["--check-tool", "nope"]); for (let i = 0; i < 100 && !h.config().servers.late; i++) await sleep(20);
    edit(c => c.graylog.stdio.env.PASSWORD = "rotated"); await bad(failing, /has no tool nope/); assert.equal(h.config().servers.graylog.stdio.env.PASSWORD, "rotated"); edit(c => c.graylog.stdio.env.PASSWORD = SECRET);
    edit(c => c.late = { shared: true, stdio: late }); const slowStart = h.run("ctl.mjs", ["reload", "late"]); await sleep(500); edit(c => delete c.late);
    await bad(slowStart, /its entry changed while the new copy started/); assert(!(await good(h.run("ctl.mjs", ["status"]))).includes("late:"));
    ok("a failed add keeps an edit of another entry; a copy that starts after its add gave up is not taken in");

    const held = fs.openSync(path.join(h.dir, "lock"), fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NONBLOCK | 0x20); // O_EXLOCK, as another run holds it
    const locked = state(); for (const p of [h.add("eventengine"), h.remove("graylog"), h.install(), h.run("uninstall.mjs")]) await bad(p, /another add, remove, install or uninstall is running/);
    assert.deepEqual(state(), locked); await good(h.run("ctl.mjs", ["add", "eventengine"])); fs.closeSync(held);
    const both = await Promise.all([h.add("eventengine", SWITCH), h.remove("mongo-ro")]);
    for (const x of both) assert(x.code === 0 || /another add, remove/.test(x.out), x.out);
    if (both[0].code) await good(h.add("eventengine", SWITCH)); if (both[1].code) await good(h.remove("mongo-ro"));
    const names = ["eventengine", "graylog", "mongodb"]; assert.deepEqual(Object.keys(h.config().servers).sort(), names); assert.deepEqual(Object.keys(json(path.join(h.dir, "installed.json")).entries).sort(), names);
    assert.deepEqual(names.map(n => json(h.mcp).mcpServers[n].type), ["http", "http", "http"]); assert.deepEqual(json(h.mcp).mcpServers["mongo-ro"], cwd);
    const parallel = await Promise.all([1, 2, 3, 4].map(() => h.run("ctl.mjs", ["remove", "mongodb"]))); assert.equal(parallel.filter(x => /removed: mongodb/.test(x.out)).length, 1, JSON.stringify(parallel));
    ok("add and remove at the same time: one waits its turn or says so, the files stay whole");

    // remove: a password changed in config.json is kept, the processes stop, the others stay
    await good(h.add("mongodb", SWITCH)); const g = await session(h, "mongodb"); await g.call("use_connection", { name: "beta" }); const child = (await g.call("child")).result.child, own = (await g.call("read", { ms: 0 })).result.pid;
    const file = path.join(h.dir, "config.json"), cfg = json(file); cfg.servers.mongodb.stdio.env.PASSWORD = "rotated"; fs.writeFileSync(file, JSON.stringify(cfg));
    r = await good(h.remove("mongodb")); assert(/open now lose this server until they restart/.test(r), r);
    assert.deepEqual(json(h.mcp).mcpServers.mongodb, entry({ env: { PASSWORD: "rotated" } })); assert.match((await g.call("read")).error.message, /no longer shared. It comes back when the user restarts this session, on its default environment. Nothing was run/);
    for (let i = 0; i < 60 && (alive(child) || alive(own)); i++) await sleep(50); assert(!alive(child) && !alive(own), "processes left after remove");
    assert.equal((await s.call("read", { ms: 0 })).result.pid, pid); await bad(h.remove("mongodb"), /not shared/);
    await good(h.add("mongodb")); assert.match((await g.call("read")).error.message, /beta.*without a switch tool.*--switch-tool/); await good(h.remove("mongodb"));
    await good(h.add("mongodb", SWITCH)); assert.equal((await g.call("read")).result.env, "beta"); await good(h.remove("mongodb"));
    ok("remove: the entry goes back with the changed password, its processes stop, the others are untouched; an open session never changes environment, also when the server is added again");

    await good(h.run("ctl.mjs", ["reload", "graylog"])); await bad(h.run("ctl.mjs", ["reload", "nope"]), /no such server/);
    const kept = read(file); fs.writeFileSync(file, `{"x": ${SECRET}`); await bad(h.run("ctl.mjs", ["reload", "graylog"]), /not valid JSON/); fs.writeFileSync(file, kept);
    const log = read(path.join(h.dir, "adapter.log")); assert(/graylog: reloaded/.test(log) && /mongodb: removed/.test(log) && !log.includes(SECRET) && !log.includes(token), log);
    ok("status and reload; the log has no arguments or secrets");

    fs.writeFileSync(h.mcp, read(h.mcp).replace('"command": "x"', '"command": "edited"')); // the user edits another entry
    await good(h.run("uninstall.mjs"));
    assert.equal(read(h.mcp), text.replace('"command": "x"', '"command": "edited"').replace(JSON.stringify(entry(), null, 2).replaceAll("\n", "\n    "), JSON.stringify(entry({ env: { PASSWORD: "rotated" } }), null, 2).replaceAll("\n", "\n    "))); assert.equal(mode(h.mcp), 0o600);
    assert(!fs.existsSync(h.plist) && await gone()); assert.deepEqual(leftovers(h), []); assert(fs.existsSync(path.join(h.dir, bak)));
    await bad(h.run("ctl.mjs", ["status"]), /ENOENT/);
    ok("uninstall: every added entry goes back, later edits stay, service gone"); }

  { const h = home("killed"); await good(h.install()); await good(h.add("graylog", SWITCH)); const s = await session(h, "graylog"), pid = (await s.call("read", { ms: 0 })).result.pid;
    let early = 0, late = 0;
    for (let ms = 30; ms <= 600; ms += 30) {
      const a = h.start("ctl.mjs", ["add", "eventengine", "--checked", ...SWITCH]); await sleep(ms); a.p.kill("SIGKILL"); await a.done;
      const e = json(h.mcp).mcpServers.eventengine;
      if (e.type === "http") { late++; } else { early++; assert.deepEqual(e, entry()); assert(read(h.mcp).includes(JSON.stringify(entry()))); }
      assert.equal((await s.call("read", { ms: 0 })).result.pid, pid, "after a kill at " + ms);
      const r = await h.remove("eventengine"); assert(r.code === 0 || /not shared/.test(r.out), r.out); assert.deepEqual(json(h.mcp).mcpServers.eventengine, entry());
    }
    assert(early, "no kill before the write"); await good(h.add("eventengine", SWITCH)); await good(h.run("uninstall.mjs")); assert.equal(read(h.mcp), original()); assert(await gone());
    ok(`add killed at 20 moments (${early} before the write of ~/.mcp.json, ${late} after): old or new entry, the others keep running, remove cleans up`); }

  { const h = home("changed"); await good(h.install()); for (const n of ["mongodb", "graylog", "eventengine"]) await good(h.add(n));
    const c = json(h.mcp); c.mcpServers.graylog = { command: "mine" }; fs.writeFileSync(h.mcp, JSON.stringify(c, null, 2));
    const file = path.join(h.dir, "config.json"), cfg = json(file); cfg.servers.mongodb.stdio.env.PASSWORD = "rotated"; fs.writeFileSync(file, JSON.stringify(cfg));
    const r = await good(h.run("uninstall.mjs", [], { STUB_FAIL: "late" })); assert(/left alone: graylog/.test(r), r);
    const now = json(h.mcp).mcpServers; assert.equal(now.graylog.command, "mine"); assert.deepEqual(now.mongodb, entry({ env: { PASSWORD: "rotated" } })); assert.deepEqual(now.eventengine, entry()); assert(await gone()); assert.deepEqual(leftovers(h), []);
    ok("uninstall leaves an entry the user replaced, keeps a password changed in config.json, and waits for a slow stop"); }

  { const d = path.join(TMP, "adapter"); fs.mkdirSync(d);
    const cfg = path.join(d, "config.json"), tok = path.join(d, "token"), log = path.join(d, "log");
    fs.writeFileSync(tok, SECRET, { mode: 0o600 });
    fs.writeFileSync(cfg, JSON.stringify({ port: PORT, tokenFile: tok, servers: {} }), { mode: 0o600 });
    const refused = () => { const r = spawnSync("node", [path.join(HERE, "adapter.mjs"), cfg], { encoding: "utf8", timeout: 5000 }); assert(!r.stderr.includes(SECRET), r.stderr); assert.equal(r.status, 1, r.stderr); return r.stderr; };
    for (const f of [cfg, tok]) for (const m of [0o640, 0o604]) { fs.chmodSync(f, m); assert(/group or others/.test(refused())); fs.chmodSync(f, 0o600); }
    fs.writeFileSync(cfg + ".state", JSON.stringify([SECRET])); assert(/^crash: TypeError/.test(refused())); fs.writeFileSync(cfg + ".state", ""); // empty, as after a power cut: must still start
    ok("adapter: refuses a config or token open to group or others; a crash logs no file content");
    fs.writeFileSync(log, "x".repeat(2e6)); const fd = fs.openSync(log, "a"), a = spawn("node", [path.join(HERE, "adapter.mjs"), cfg], { stdio: ["ignore", fd, fd] });
    for (let i = 0; i < 100 && !read(log).endsWith("up\n"); i++) await sleep(50); a.kill(); assert(/^\S+ state file unreadable, sessions start again\nup\n$/.test(read(log)), read(log)); await gone(); ok("adapter: a log over 1 MB is emptied; an empty state file does not stop the start");

    fs.writeFileSync(cfg, JSON.stringify({ port: PORT, tokenFile: tok, servers: { fake: { ...entry(), shared: true } } }));
    const b = spawn("node", [path.join(HERE, "adapter.mjs"), cfg], { stdio: ["ignore", "pipe", "pipe"] }), exit = new Promise(r => b.on("exit", r)); let err = ""; b.stderr.on("data", d => err += d); await new Promise(r => b.stdout.once("data", r));
    const post = (sid, m) => fetch(`http://127.0.0.1:${PORT}/fake`, { method: "POST", headers: { authorization: "Bearer " + SECRET, ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...m }) });
    const sid = (await post(null, { method: "initialize" })).headers.get("mcp-session-id"), child = (await (await post(sid, { method: "tools/call", params: { name: "child" } })).json()).result.child;
    fs.rmSync(cfg + ".state"); for (const f of [".state", ".state.tmp"]) fs.mkdirSync(cfg + f); await post(sid, { method: "ping" }).catch(() => {}); // cannot save, cannot remove: crash
    const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
    assert.equal(await exit, 1); assert(/^crash: /.test(err) && !err.includes(SECRET), err); for (let i = 0; i < 40 && alive(); i++) await sleep(50); const left = alive(); if (left) process.kill(child, "SIGKILL"); assert(!left, "copy left after a crash"); ok("adapter: a crash takes the server copies with it"); }
} finally {
  for (const h of fs.readdirSync(TMP)) { try { process.kill(Number(read(path.join(TMP, h, "stub.pid")))); } catch {} }
  fs.rmSync(TMP, { recursive: true, force: true });
}
