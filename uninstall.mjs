// Puts every shared entry of ~/.mcp.json back, with any later change to its stdio part in config.json, and removes the service. Other entries are not touched.
import fs from "node:fs";
import { CONFIG, DIR, INSTALLED, MCP, lock, parse, removeService, restore, write } from "./lib.mjs";

try {
  lock();
  if (fs.existsSync(INSTALLED)) {
    const file = fs.realpathSync(MCP), text = fs.readFileSync(file, "utf8"), { entries } = parse(INSTALLED);
    write(file, restore(file, text, entries, fs.existsSync(CONFIG) ? parse(CONFIG).servers : {}, Object.keys(entries)));
  } else console.log(`no install record: ${MCP} is not touched`);
  await removeService();
  console.log("service removed. Backups and logs stay in", DIR);
} catch (e) { console.error(e.message); process.exitCode = 1; }
