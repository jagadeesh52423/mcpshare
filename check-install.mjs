// Install, status, reload and uninstall in temporary HOME folders, with fake servers and a stub for launchctl.
import { spawn, spawnSync } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import assert from "node:assert";
const HERE = import.meta.dirname, PORT = 38954, TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-share-"));
const ok = t => console.log("ok", t), mode = f => fs.statSync(f).mode & 0o777, read = f => fs.readFileSync(f, "utf8");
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

const SECRET = "s3cr3t-do-not-print", FAKE = path.join(HERE, "fake.mjs");
const entry = (extra = {}) => ({ command: "node", args: [FAKE], env: { PASSWORD: SECRET }, ...extra });
// deliberately uneven formatting around the shared entries
const original = (eventengine = entry()) => `{
  "other": {"keep":   [1, "a}b", {"c": "\\"{"}]},
  "mcpServers": {
    "untouched": { "command": "x", "env": {"K": "${SECRET}"} },
    "mongodb": ${JSON.stringify(entry(), null, 2).replaceAll("\n", "\n    ")},
    "graylog":   ${JSON.stringify(entry())},
    "eventengine": ${JSON.stringify(eventengine)}
  }
}
`;
function home(name, text = original()) {
  const HOME = path.join(TMP, name), mcp = path.join(HOME, ".mcp.json"), dir = path.join(HOME, ".mcp-share");
  fs.mkdirSync(HOME); fs.writeFileSync(mcp, text); fs.chmodSync(mcp, 0o644);
  const run = (script, args = [], env = {}) => { const r = spawnSync("node", [path.join(HERE, script), ...args], { encoding: "utf8", env: { ...process.env, HOME, CODEX_HOME: "", MCP_SHARE_LAUNCHCTL: STUB, ...env } });
    const out = r.stdout + r.stderr; assert(!out.includes(SECRET), "secret printed by " + script); return { code: r.status, out }; };
  return { HOME, mcp, dir, plist: path.join(HOME, "Library/LaunchAgents/local.mcp-share.plist"), run,
    install: (args = [], env) => run("install.mjs", ["--port", String(PORT), "--allow-lost-confirmation=mongodb", "mongodb", "graylog", "eventengine", ...args], env) };
}
const down = () => fetch(`http://127.0.0.1:${PORT}/`).then(() => false, () => true);
const gone = async () => { for (let i = 0; i < 100 && !await down(); i++) await sleep(50); return down(); };
const leftovers = h => ["config.json", "token", "installed.json"].filter(f => fs.existsSync(path.join(h.dir, f)));

try {
  { const h = home("dry"), r = h.install(); assert.equal(r.code, 0, r.out); assert(/would share: mongodb.*long reads 900 s/.test(r.out) && /dry run/.test(r.out), r.out);
    assert.equal(read(h.mcp), original()); assert.equal(mode(h.mcp), 0o644); assert(!fs.existsSync(h.dir) && !fs.existsSync(h.plist)); ok("dry run is the default and writes nothing"); }

  { for (const [what, text, args, want] of [["unknown server", original(), ["untouched"], /not checked as safe/], ["extra field", original(entry({ cwd: "/x" })), [], /has cwd/],
      ["interpolation", original(entry({ env: { A: "${HOME}" } })), [], /would not expand/], ["broken file", `{"mcpServers": {"mongodb": {"env": ${SECRET}`, [], /not valid JSON/]]) {
      const h = home(what.replace(" ", "-"), text), r = h.install(["--apply", ...args]); assert(r.code === 1 && want.test(r.out), what + ": " + r.out); assert(read(h.mcp) === text && !fs.existsSync(h.dir), what); }
    const h = home("confirms"); for (const [args, want] of [[["mongodb"], /mongodb: asks the user to confirm.*--allow-lost-confirmation=mongodb$/m], [["graylog", "mongodb"], /mongodb: asks/], [["mongodb-prod"], /mongodb-prod: asks.*\(a later step\)$/m], [["--allow-lost-confirmation=mongodb-prod", "mongodb-prod"], /not checked as safe/]]) {
      const r = h.run("install.mjs", ["--apply", ...args]); assert(r.code === 1 && want.test(r.out), r.out); assert(read(h.mcp) === original() && !fs.existsSync(h.dir)); }
    ok("refused before anything is written: a server that asks for confirmation, unknown server, extra field, ${...}, broken JSON (not quoted)"); }

  { for (const [what, text, env] of [["server-exits", original(entry({ args: ["-e", "process.exit(3)"] })), {}], ["no-config", original(entry({ env: { NO_CONFIG: "1" } })), {}], ["bootstrap-fails", original(), { STUB_FAIL: "bootstrap" }]]) {
      const h = home(what, text), r = h.install(["--apply"], env); assert(r.code === 1 && /undone/.test(r.out), r.out); if (what === "server-exits") assert(/eventengine: initialize failed/.test(r.out), r.out); if (what === "no-config") assert(/eventengine: finding a connection in its own config file failed/.test(r.out), r.out);
      assert.equal(read(h.mcp), text); assert(!fs.existsSync(h.plist)); assert.deepEqual(leftovers(h), []); assert(await gone(), "service left running"); }
    ok("a server that does not start or finds no config file, or a failed load, undoes everything by itself"); }

  { const h = home("codex"), script = path.join(h.HOME, "import-codex-mcp.py"), toml = path.join(h.HOME, ".codex/config.toml");
    fs.mkdirSync(path.dirname(toml)); fs.writeFileSync(script, "reads .mcp.json only");
    fs.writeFileSync(toml, `[mcp_servers.node_repl]\ncommand = "x"\n\n[mcp_servers.graylog]\ncommand = "python3"\nargs = ["${script}", "--run", "graylog"]\n[mcp_servers.graylog.tools.q]\nx = 1\n\n[mcp_servers."mongodb"]\ncommand = "own"\n`);
    assert(/would lose graylog:/.test(h.install().out));
    const r = h.install(["--apply"]); assert(r.code === 1 && /--allow-codex-break/.test(r.out), r.out); assert(read(h.mcp) === original() && !fs.existsSync(h.dir));
    assert.equal(h.install(["--apply", "--allow-codex-break"]).code, 0); assert.equal(h.run("uninstall.mjs").code, 0); assert(await gone());
    fs.writeFileSync(script, 'SHARE = HOME / ".mcp-share/config.json"'); const fixed = h.install(["--apply"]); assert(fixed.code === 0 && !/would lose/.test(fixed.out), fixed.out);
    assert.equal(h.run("uninstall.mjs").code, 0); assert(await gone());
    ok("codex: --apply refused while a synced entry would break, unless allowed or the script reads ~/.mcp-share"); }

  { const h = home("good"), r = h.install(["--apply"]); assert.equal(r.code, 0, r.out);
    const after = read(h.mcp), c = JSON.parse(after).mcpServers, token = read(path.join(h.dir, "token"));
    assert.equal(mode(h.mcp), 0o600); assert.equal(mode(h.dir), 0o700);
    for (const f of fs.readdirSync(h.dir).filter(f => f !== "adapter.log")) assert.equal(mode(path.join(h.dir, f)), 0o600, f);
    const bak = fs.readdirSync(h.dir).find(f => f.startsWith("mcp.json.bak-")); assert.equal(read(path.join(h.dir, bak)), original());
    for (const n of ["mongodb", "graylog", "eventengine"]) assert.deepEqual(c[n], { type: "http", url: `http://127.0.0.1:${PORT}/${n}`, headers: { Authorization: "Bearer " + token }, timeout: n === "mongodb" ? 960000 : 360000 });
    const head = original().slice(0, original().indexOf('"mongodb"')); assert(after.startsWith(head)); assert(after.includes('"mongodb": {\n      "type": "http",'), after);
    const cfg = JSON.parse(read(path.join(h.dir, "config.json"))); assert.equal(cfg.servers.graylog.switchTool, "use_connection"); assert.equal(cfg.servers.mongodb.switchTool, undefined);
    for (const n of ["mongodb", "graylog", "eventengine"]) assert.deepEqual(cfg.servers[n].stdio, entry(), n);
    assert(cfg.servers.mongodb.shared && cfg.servers.mongodb.tools.find.timeoutMs === 9e5 && cfg.servers.mongodb.timeoutMs === 3e5);
    const p = read(h.plist); assert(p.includes(process.execPath) && /RunAtLoad<\/key><true/.test(p) && /KeepAlive<\/key><true/.test(p) && /ExitTimeOut<\/key><integer>45/.test(p)); assert(!p.includes(token) && !p.includes(SECRET));
    if (process.platform === "darwin") assert.equal(spawnSync("plutil", ["-lint", h.plist]).status, 0);
    ok("install: entries replaced, rest byte for byte, 0600 everywhere, backup, limits, plist without secrets, healthy");

    const s = h.run("ctl.mjs", ["status"]); assert(s.code === 0 && /mongodb: 1 running copies, 0 calls in flight/.test(s.out), s.out);
    const slow = fetch(`http://127.0.0.1:${PORT}/mongodb`, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
    const sid = (await slow).headers.get("mcp-session-id"), call = fetch(`http://127.0.0.1:${PORT}/mongodb`, { method: "POST", headers: { authorization: "Bearer " + token, "mcp-session-id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read", arguments: { ms: 1500, x: SECRET } } }) });
    await sleep(200); assert(/mongodb: 1 running copies, 1 calls in flight/.test(h.run("ctl.mjs", ["status"]).out)); await (await call).text();
    assert.equal(h.run("ctl.mjs", ["reload", "mongodb"]).code, 0); assert.equal(h.run("ctl.mjs", ["reload", "nope"]).code, 1);
    fs.writeFileSync(path.join(h.dir, "config.json"), `{"x": ${SECRET}`); const bad = h.run("ctl.mjs", ["reload", "mongodb"]); assert(bad.code === 1 && /not valid JSON/.test(bad.out), bad.out);
    fs.writeFileSync(path.join(h.dir, "config.json"), JSON.stringify(cfg));
    const log = read(path.join(h.dir, "adapter.log")); assert(/mongodb: reloaded/.test(log) && !log.includes(SECRET) && !log.includes(token), log);
    ok("status and reload; the log has no arguments or secrets");

    assert(/already installed/.test(h.install(["--apply"]).out));
    fs.writeFileSync(h.mcp, after.replace('"command": "x"', '"command": "edited"')); // the user edits another entry
    const u = h.run("uninstall.mjs"); assert.equal(u.code, 0, u.out);
    assert.equal(read(h.mcp), original().replace('"command": "x"', '"command": "edited"')); assert.equal(mode(h.mcp), 0o600);
    assert(!fs.existsSync(h.plist) && await gone()); assert.deepEqual(leftovers(h), []); assert(fs.existsSync(path.join(h.dir, bak)));
    assert.equal(h.run("ctl.mjs", ["status"]).code, 1);
    ok("uninstall: only the shared entries go back, later edits stay, service gone"); }

  { const h = home("changed"); assert.equal(h.install(["--apply"]).code, 0);
    const c = JSON.parse(read(h.mcp)); c.mcpServers.graylog = { command: "mine" }; fs.writeFileSync(h.mcp, JSON.stringify(c, null, 2));
    const file = path.join(h.dir, "config.json"), cfg = JSON.parse(read(file)); cfg.servers.mongodb.stdio.env.PASSWORD = "rotated"; fs.writeFileSync(file, JSON.stringify(cfg));
    const u = h.run("uninstall.mjs", [], { STUB_FAIL: "late" }); assert.equal(u.code, 0, u.out); assert(/left alone: graylog/.test(u.out), u.out);
    const now = JSON.parse(read(h.mcp)).mcpServers; assert.equal(now.graylog.command, "mine"); assert.deepEqual(now.mongodb, entry({ env: { PASSWORD: "rotated" } })); assert.deepEqual(now.eventengine, entry()); assert(await gone()); assert.deepEqual(leftovers(h), []);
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
