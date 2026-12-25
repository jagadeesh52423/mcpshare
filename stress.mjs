import { spawn } from "node:child_process"; import fs from "node:fs"; const P = 38951, T = "t" + Math.random();
fs.writeFileSync("fake.json", JSON.stringify({ port: P, tokenFile: "fake.token", servers: { fake: { command: "node", args: ["fake.mjs"], shared: true, switchTool: process.argv[2] === "naive" ? undefined : "use_connection" } } }), { mode: 0o600 });
fs.writeFileSync("fake.token", T, { mode: 0o600 });
const a = spawn("node", ["adapter.mjs", "fake.json"]); await new Promise(r => a.stdout.once("data", r));
const post = async (sid, m, h = {}) => { const r = await fetch(`http://127.0.0.1:${P}/fake`, { method: "POST", headers: { authorization: "Bearer " + T, ...(sid ? { "mcp-session-id": sid } : {}), ...h }, body: JSON.stringify({ jsonrpc: "2.0", ...m }) }); return { s: r.status, sid: r.headers.get("mcp-session-id"), b: r.status === 200 ? await r.json() : null }; };
const call = (sid, name, args, id = 7) => post(sid, { id, method: "tools/call", params: { name, arguments: args } }); let n = 0, wrongEnv = 0, wrongEcho = 0;
await Promise.all(Array.from({ length: 30 }, async (_, i) => { const { sid } = await post(null, { id: 1, method: "initialize", params: {} }); let env = "default";
  for (let j = 0; j < 60; j++) { if (Math.random() < .15) { env = "env" + (Math.random() * 4 | 0); await call(sid, "use_connection", { name: env }); }
    const rs = await Promise.all([0, 1].map(k => call(sid, "q", { x: `${i}.${j}.${k}` }))); rs.forEach((r, k) => { n++; if (r.b.result.env !== env) wrongEnv++; if (r.b.result.echo !== `${i}.${j}.${k}`) wrongEcho++; }); } }));
console.log(process.argv[2] || "adapter", { sessions: 30, calls: n, wrongEnv, wrongEcho });
if (process.argv[2] !== "naive") { const { sid } = await post(null, { id: 1, method: "initialize", params: {} }); await call(sid, "use_connection", { name: "bad" }); const e = (await call(sid, "q", {})).b.result.env;
  const cr = (await call(sid, "crash", {})).b; const back = (await call(sid, "q", { x: 1 })).b;
  console.log({ failedSwitchKeeps: e, crash: cr.error?.message, afterCrash: back.result?.env, noToken: (await post(null, { id: 1, method: "initialize" }, { authorization: "" })).s, browserOrigin: (await post(null, { id: 1, method: "initialize" }, { origin: "http://evil" })).s, badSession: (await call("x", "q", {})).s }); }
a.on("exit", () => { for (const f of ["fake.json", "fake.json.state", "fake.token"]) fs.rmSync(f); }); a.kill();
