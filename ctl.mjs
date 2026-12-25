// node ctl.mjs status | reload <server>
import fs from "node:fs";
import { CONFIG, parse, request } from "./lib.mjs";

const [command, name] = process.argv.slice(2);
try {
  if (command !== "status" && !(command === "reload" && name)) throw new Error("usage: node ctl.mjs status | reload <server>");
  const { port, tokenFile } = parse(CONFIG), token = fs.readFileSync(tokenFile, "utf8").trim();
  const r = await request(port, token, command === "status" ? "_status" : "_reload/" + name, { method: command === "status" ? "GET" : "POST", ms: 33e4 })
    .catch(() => { throw new Error(`down: nothing answers on port ${port}`); });
  if (r.status !== 200) throw new Error(r.status === 404 ? `no such server: ${name}` : r.error ?? `failed with HTTP ${r.status}`);
  if (command === "reload") console.log("reloaded:", name);
  else { console.log(`up on port ${port}`); for (const [n, s] of Object.entries(r.servers)) console.log(`${n}: ${s.copies} running copies, ${s.calls} calls in flight`); }
} catch (e) { console.error(e.message); process.exitCode = 1; }
