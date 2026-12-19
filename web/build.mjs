// 把要上線的檔案複製到 web/public（只放網頁需要的，不把整個 repo 丟上去）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "web", "public");
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, "data"), { recursive: true });
fs.mkdirSync(path.join(OUT, "icons"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "index.html"), path.join(OUT, "index.html"));
fs.copyFileSync(path.join(ROOT, "data", "etfs.json"), path.join(OUT, "data", "etfs.json"));
for (const f of ["manifest.webmanifest", "sw.js"]) fs.copyFileSync(path.join(ROOT, "web", f), path.join(OUT, f));
for (const f of fs.readdirSync(path.join(ROOT, "web", "icons"))) fs.copyFileSync(path.join(ROOT, "web", "icons", f), path.join(OUT, "icons", f));
console.log("web/public 已更新：", fs.readdirSync(OUT).join("、"));
