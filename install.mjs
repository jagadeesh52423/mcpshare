// Sets up the shared background service, with no servers yet: add them with ctl.mjs.
// node install.mjs [--apply] [--port N]   Without --apply nothing is written.
import fs from "node:fs"; import path from "node:path"; import { randomBytes } from "node:crypto"; import { parseArgs } from "node:util";
import { CONFIG, DIR, HOME, INSTALLED, LABEL, PLIST, TOKEN, domain, launchctl, lock, removeService, request, sleep, write } from "./lib.mjs";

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

async function install(port) {
  const token = randomBytes(32).toString("hex");
  try {
    write(TOKEN, token);
    write(CONFIG, JSON.stringify({ port, tokenFile: TOKEN, servers: {} }, null, 2) + "\n");
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    write(PLIST, plist());
    launchctl("bootstrap", domain, PLIST);
    let up = false;
    for (const until = Date.now() + 3e4; !up && Date.now() < until; await sleep(200))
      up = await request(port, token, "_status", { method: "GET", ms: 2000 }).then(r => r.status === 200, () => false);
    if (!up) throw new Error(`the service did not come up on port ${port}; see ${DIR}/adapter.log`);
    write(INSTALLED, JSON.stringify({ entries: {} }));
  } catch (e) {
    const undone = await removeService().then(() => "undone: the service is removed", u => `not undone, run uninstall.mjs: ${u.message}`);
    throw new Error(`${e.message}\n${undone}`);
  }
}

try {
  let values;
  try { ({ values } = parseArgs({ options: { apply: { type: "boolean" }, port: { type: "string", default: "38900" } } })); } catch { values = {}; }
  const port = Number(values.port);
  if (!Number.isInteger(port)) throw new Error("usage: node install.mjs [--apply] [--port N]   (servers are added with: node ctl.mjs add <server>)");
  if (values.apply) lock();
  if (fs.existsSync(INSTALLED) || fs.existsSync(PLIST)) throw new Error("already installed: add servers with node ctl.mjs add <server>");
  if (values.apply) { await install(port); console.log(`installed: the service listens on port ${port}. Add servers with: node ctl.mjs add <server>`); }
  else console.log(`would install the service on port ${port}\ndry run: nothing was written. Add --apply to install.`);
} catch (e) { console.error(e.message); process.exitCode = 1; }
