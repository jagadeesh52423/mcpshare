// Puts the shared entries of ~/.mcp.json back, with any later change to their stdio part in config.json, and removes the service. Other entries are not touched.
import fs from "node:fs"; import { isDeepStrictEqual } from "node:util";
import { CONFIG, DIR, INSTALLED, MCP, format, parse, removeService, splice, write } from "./lib.mjs";

try {
  if (fs.existsSync(INSTALLED)) {
    const file = fs.realpathSync(MCP);
    let text = fs.readFileSync(file, "utf8");
    const now = parse(file, text).mcpServers, servers = fs.existsSync(CONFIG) ? parse(CONFIG).servers : {};
    for (const [name, { url, before }] of Object.entries(parse(INSTALLED).entries)) {
      if (now?.[name]?.url !== url) { console.log(`left alone: ${name} was changed or removed after the install; the old entry is in ${DIR}/mcp.json.bak-*`); continue; }
      const stdio = servers[name]?.stdio, same = !stdio || isDeepStrictEqual(stdio, JSON.parse(before));
      text = splice(text, name, same ? before : format(text, name, stdio)); console.log("restored:", name);
    }
    write(file, text);
  } else console.log(`no install record: ${MCP} is not touched`);
  await removeService();
  console.log("service removed. Backups and logs stay in", DIR);
} catch (e) { console.error(e.message); process.exitCode = 1; }
