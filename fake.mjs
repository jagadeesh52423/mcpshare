import { createInterface } from "node:readline"; import fs from "node:fs"; import { spawn } from "node:child_process"; let env = "default", stuck = false; const timers = new Map();
const w = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result })), log = s => process.env.LOG && fs.appendFileSync(process.env.LOG, s + "\n");
process.on("SIGTERM", () => stuck || process.exit(0));
createInterface({ input: process.stdin }).on("line", l => { const m = JSON.parse(l); if (stuck) return;
  if (m.method === "notifications/cancelled") { const t = timers.get(m.params.requestId); if (t) { clearTimeout(t[0]); log("C " + t[1]); } return; }
  if (m.id === undefined) return;
  if (m.method === "initialize") return w(m.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
  if (m.method === "ping") return w(m.id, {});
  if (m.method === "tools/list") return w(m.id, { tools: [["read", "Read the current records. Takes ms milliseconds.", { readOnlyHint: true }], ["write", "Write one record with the given id. Takes ms milliseconds.", {}]].concat([["use_connection", "Pick the environment.", {}], ["list_connections", "List the environments.", { readOnlyHint: true }], ...(process.env.CAN_DROP ? [["drop-database", "Drop it.", {}]] : [])]).map(([name, description, annotations]) => ({ name, description, annotations, inputSchema: { type: "object", properties: { id: { type: "string" }, ms: { type: "number" } } } })) });
  if (m.id === "ask" && !m.method) { w(timers.get("ask"), { answer: m.error?.code ?? m.result }); return; }
  const n = m.params?.name, a = m.params?.arguments || {}; if (n === "crash") process.exit(1);
  if (n === "child") { const c = spawn("node", ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1e3)"], { stdio: "ignore" }); c.unref(); return w(m.id, { child: c.pid }); } // like npx: a grandchild
  if (n === "ask") { timers.set("ask", m.id); return console.log(JSON.stringify({ jsonrpc: "2.0", id: "ask", method: a.method, params: { message: a.x } })); }
  if (n === "list_connections") return w(m.id, { content: [{ type: "text", text: process.env.NO_CONFIG ? "No connections found. Add connections to x" : "a" }] });
  if (n === "use_connection") { if (a.name === "bad") return w(m.id, { isError: true, content: [] }); env = a.name; return w(m.id, { env }); }
  if (n === "stuck") { log("W " + a.id); stuck = true; setInterval(() => {}, 1e3); return; }
  if (n !== "read" && a.id) log("W " + a.id); // the write happens when the call starts
  timers.set(m.id, [setTimeout(() => { const o = { env, echo: a.x, pid: process.pid, v: process.env.VERSION };
    const text = n === "read" ? "records: " + JSON.stringify(process.env.LOG && fs.existsSync(process.env.LOG) ? fs.readFileSync(process.env.LOG, "utf8").split("\n").filter(x => x.startsWith("W ")).map(x => x.slice(2)) : []) : "written " + a.id;
    w(m.id, { content: [{ type: "text", text }], ...o }); }, a.ms ?? Math.random() * 25), a.id]); });
