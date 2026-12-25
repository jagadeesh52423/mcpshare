// Shared by install.mjs, uninstall.mjs and ctl.mjs.
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
export const HOME = os.homedir(), DIR = path.join(HOME, ".mcp-share"), MCP = path.join(HOME, ".mcp.json"), LABEL = "local.mcp-share";
export const CONFIG = path.join(DIR, "config.json"), TOKEN = path.join(DIR, "token"), INSTALLED = path.join(DIR, "installed.json");
export const PLIST = path.join(HOME, "Library/LaunchAgents", LABEL + ".plist");
export const domain = `gui/${process.getuid()}`, service = `${domain}/${LABEL}`;
export const launchctl = (...args) => execFileSync(process.env.MCP_SHARE_LAUNCHCTL || "/bin/launchctl", args, { stdio: "ignore" }); // the variable is for tests
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export function parse(file, text = fs.readFileSync(file, "utf8")) { // JSON.parse quotes the text in its errors, and the text holds secrets
  try { return JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON`); } }
export function write(file, text) { const tmp = file + ".mcp-share-tmp"; fs.rmSync(tmp, { force: true });
  try { fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx", flush: true }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } }
// One add, remove, install or uninstall at a time. The kernel drops the lock when the process ends, however it ends.
// ponytail: O_EXLOCK is macOS only (not in fs.constants), as is the rest of this tool.
export function lock() {
  fs.mkdirSync(DIR, { recursive: true }); fs.chmodSync(DIR, 0o700);
  try { fs.openSync(path.join(DIR, "lock"), fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NONBLOCK | 0x20, 0o600); }
  catch (e) { throw e.code === "EAGAIN" ? new Error("another add, remove, install or uninstall is running: try again when it is done") : e; } }
// The text of ~/.mcp.json with the named shared entries put back, with any later change to their stdio part in config.json.
export function restore(file, text, entries, servers, names) {
  const now = parse(file, text).mcpServers;
  for (const name of names) { const { url, before } = entries[name];
    if (now?.[name]?.url !== url) { console.log(`left alone: ${name} was changed or removed after it was shared; the old entry is in ${DIR}/mcp.json.bak-*`); continue; }
    const stdio = servers[name]?.stdio, same = !stdio || isDeepStrictEqual(stdio, JSON.parse(before));
    text = splice(text, name, same ? before : format(text, name, stdio)); console.log("restored:", name); }
  return text; }
export async function removeService() {
  const loaded = () => { try { launchctl("print", service); return true; } catch { return false; } };
  try { launchctl("bootout", service); } catch {} // not loaded, or still answering its last calls: the loop waits for that
  for (const end = Date.now() + 5e4; loaded(); await sleep(200)) if (Date.now() > end) throw new Error(`the service is still loaded: launchctl bootout ${service}`);
  for (const f of [PLIST, INSTALLED, CONFIG, TOKEN, CONFIG + ".state"]) fs.rmSync(f, { force: true }); }

// Finds one server's text in ~/.mcp.json, so an edit leaves every other byte as it was.
const WS = /\s*/y, STRING = /"(?:[^"\\]|\\.)*"/y, SCALAR = /[^,\]}\s]+/y;
const eat = (re, t, i) => { re.lastIndex = i; re.exec(t); return re.lastIndex; };
function end(t, i) { // where the value starting at i ends
  if (t[i] === '"') return eat(STRING, t, i);
  if (t[i] !== "{" && t[i] !== "[") return eat(SCALAR, t, i);
  for (let depth = 0; ;) { if (t[i] === '"') { i = eat(STRING, t, i); continue; }
    if (t[i] === "{" || t[i] === "[") depth++; else if (t[i] === "}" || t[i] === "]") depth--;
    i++; if (!depth) return i; } }
function member(t, i, key) { // [start, end] of key's value in the object at i; the last one wins, as in JSON.parse
  let found;
  for (i = eat(WS, t, i + 1); t[i] === '"';) { const k = eat(STRING, t, i), v = eat(WS, t, eat(WS, t, k) + 1), e = end(t, v);
    if (JSON.parse(t.slice(i, k)) === key) found = [v, e];
    i = eat(WS, t, e); if (t[i] === ",") i = eat(WS, t, i + 1); }
  return found; }
export const span = (text, name) => member(text, member(text, eat(WS, text, 0), "mcpServers")[0], name);
export const splice = (text, name, value) => { const [a, b] = span(text, name); return text.slice(0, a) + value + text.slice(b); };
export const format = (text, name, value) => { // value as JSON, indented like the file around it
  const [a] = span(text, name), base = text.slice(text.lastIndexOf("\n", a) + 1, a).match(/^[ \t]*/)[0];
  return JSON.stringify(value, null, text.match(/\n([ \t]+)/)?.[1]).replaceAll("\n", "\n" + base); };

export async function request(port, token, url, { method = "POST", sid, body, ms = 6e4 } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/${url}`, { method, signal: AbortSignal.timeout(ms),
    headers: { authorization: "Bearer " + token, ...(sid ? { "mcp-session-id": sid } : {}) }, ...(body ? { body: JSON.stringify({ jsonrpc: "2.0", ...body }) } : {}) });
  const text = await r.text(); return { status: r.status, sid: r.headers.get("mcp-session-id"), ...(text ? JSON.parse(text) : {}) }; }
