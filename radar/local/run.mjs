// ETF 回檔雷達：在電腦上算「全部」ETF 的罕見度，算完上傳到 Cloudflare Worker。
//
// 用法（在 D:\ETF）：
//   node radar/local/run.mjs                    # 抓資料（有時間預算）→ 計算 → 上傳
//   node radar/local/run.mjs --max-minutes 60   # 只花 60 分鐘抓資料（第一次補歷史會很久，分幾次跑）
//   node radar/local/run.mjs --no-upload        # 只算不傳
//   node radar/local/run.mjs --codes 0050 0056  # 只處理指定幾檔
//
// 資料：上市用證交所 STOCK_DAY（每檔每月一次請求）、上櫃用櫃買 tradingStock；除息用證交所 TWT49U，
//       上櫃沒有除息歷史表，改從「除息日價格跳動」推算息值（見 inferDivs）。
// 歷史價格存在 radar/cache/（不進 git），已抓完的月份不會重抓，所以中途停掉下次會接著做。
// 計算直接用 Worker 同一份 cloudflare/src/radar.js，結果跟 Worker 版一致。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compute, forPage, CODES as RADAR14, rocToIso } from "../../cloudflare/src/radar.js";
import { renderCard } from "./card.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const CACHE = path.join(ROOT, "radar", "cache");
const SERIES = path.join(CACHE, "series");
const SITE = process.env.ETF_SITE || "https://etf-tools.qswed703761.workers.dev";
const KEY_FILE = process.env.ETF_KEY_FILE || "D:\\ETF_ADMIN_KEY.txt";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i < 0 ? d : args[i + 1]; };
const MAX_MIN = +opt("--max-minutes", 150);
const NO_UPLOAD = args.includes("--no-upload");
const onlyCodes = args.includes("--codes") ? args.slice(args.indexOf("--codes") + 1).filter(a => !a.startsWith("--")) : null;
const T0 = Date.now();
const timeLeft = () => MAX_MIN * 60e3 - (Date.now() - T0);
const log = (...a) => console.log(new Date().toLocaleTimeString("zh-TW", { hour12: false }), ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- 日期
const twNow = () => new Date(Date.now() + 8 * 3600e3);
const today = twNow().toISOString().slice(0, 10);
const ym = (iso) => iso.slice(0, 7);
function addMonths(m, n) { let [y, mo] = m.split("-").map(Number); mo += n; while (mo > 12) { y++; mo -= 12; } while (mo < 1) { y--; mo += 12; } return `${y}-${String(mo).padStart(2, "0")}`; }
const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// ---------------------------------------------------------------- 名單與快取
// 只算規模夠大的 ETF（預設 ≥ 300 億；可用 --min-size 改），雷達原本的 14 檔一律保留
const MIN_SIZE = +opt("--min-size", 300);
// 額外指定要算的 ETF（radar/watchlist.json 的 codes），不受規模門檻限制
const WATCHLIST = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "radar", "watchlist.json"), "utf8")).codes || []; } catch { return []; } })();
const universe = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "etfs.json"), "utf8")).etfs
  .filter(e => /^00/.test(e.code) && ((e.fundSize100M ?? 0) >= MIN_SIZE || RADAR14.includes(e.code) || WATCHLIST.includes(e.code)))
  .map(e => ({ code: e.code, name: e.name, market: e.market }));
const names = Object.fromEntries(universe.map(u => [u.code, u.name]));
const marketOf = Object.fromEntries(universe.map(u => [u.code, u.market]));
let codes = universe.map(u => u.code);
if (onlyCodes) codes = codes.filter(c => onlyCodes.includes(c));
fs.mkdirSync(SERIES, { recursive: true });

// 同一時間只跑一份（兩份同時寫快取會互相蓋掉）
const LOCK = path.join(CACHE, "run.lock");
if (fs.existsSync(LOCK)) {
  const pid = +fs.readFileSync(LOCK, "utf8");
  let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
  if (alive && pid !== process.pid) { log(`已經有一份在跑（pid ${pid}），這次不執行`); process.exit(0); }
}
fs.writeFileSync(LOCK, String(process.pid));
process.on("exit", () => { try { if (+fs.readFileSync(LOCK, "utf8") === process.pid) fs.unlinkSync(LOCK); } catch {} });

const monthsFile = path.join(CACHE, "months.json");
const MONTHS = fs.existsSync(monthsFile) ? JSON.parse(fs.readFileSync(monthsFile, "utf8")) : {};   // { code: ["2026-10", ...] } 已完整抓過的月份
const saveMonths = () => fs.writeFileSync(monthsFile, JSON.stringify(MONTHS));

const seriesPath = (c) => path.join(SERIES, c + ".csv");
function loadSeries(c) {
  const m = new Map();
  if (fs.existsSync(seriesPath(c))) for (const l of fs.readFileSync(seriesPath(c), "utf8").split("\n")) {
    const p = l.trim().split(","); if (p.length === 3) m.set(p[0], [p[0], +p[1], p[2]]);
  }
  return m;
}
function saveSeries(c, m) {
  const rows = [...m.values()].sort((a, b) => a[0] < b[0] ? -1 : 1);
  fs.writeFileSync(seriesPath(c), rows.map(r => r.join(",")).join("\n") + "\n");
}
// 第一次：雷達原本 14 檔的歷史（repo 裡已有）直接拿來當快取，不用重抓
for (const c of RADAR14) {
  if (fs.existsSync(seriesPath(c))) continue;
  const f = path.join(ROOT, "radar", "data", "series", c + ".csv");
  if (!fs.existsSync(f)) continue;
  const m = new Map(), done = new Set();
  for (const l of fs.readFileSync(f, "utf8").split("\n")) {
    const p = l.trim().split(","); if (p.length !== 3) continue;
    const iso = rocToIso(p[0]); m.set(iso, [iso, +p[1], p[2]]); done.add(ym(iso));
  }
  saveSeries(c, m);
  const last = [...m.keys()].sort().pop();
  MONTHS[c] = [...done].filter(x => x < ym(last));
}
saveMonths();

// ---------------------------------------------------------------- 抓資料
class Blocked extends Error {}
const PAUSE = { TWSE: 3000, TPEx: 1500 };
const blocked = { TWSE: false, TPEx: false };
async function getJson(url, host) {
  await sleep(PAUSE[host]);
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  const text = await r.text();
  if (r.status === 429 || r.status === 403) throw new Blocked(`${host} HTTP ${r.status}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  try { return JSON.parse(text); } catch { throw new Blocked(`${host} 回傳的不是 JSON（可能被擋）`); }
}
const num = (s) => String(s ?? "").replace(/,/g, "").trim();
function cleanChg(s) {
  s = String(s ?? "").replace(/[,\s]/g, "");
  if (/^[+-]?\d/.test(s) || s.startsWith("X")) return s;
  return /除|X/.test(s) ? "X0.00" : "0.00";
}
async function fetchMonth(code, month) {
  const rows = [];
  if (marketOf[code] === "TPEx") {
    const js = await getJson(`https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?code=${code}&date=${month.replace("-", "/")}/01&response=json`, "TPEx");
    for (const r of js?.tables?.[0]?.data || []) {
      const close = num(r[6]); if (close === "" || close === "--" || close === "----") continue;
      rows.push([rocToIso(String(r[0]).trim()), parseFloat(close), cleanChg(r[7])]);
    }
  } else {
    const js = await getJson(`https://www.twse.com.tw/exchangeReport/STOCK_DAY?response=json&date=${month.replace("-", "")}01&stockNo=${code}`, "TWSE");
    if (js?.stat === "OK" && js.fields) {
      const ci = js.fields.indexOf("收盤價"), xi = js.fields.indexOf("漲跌價差");
      for (const r of js.data || []) {
        const close = num(r[ci]); if (close === "" || close === "--") continue;
        rows.push([rocToIso(String(r[0]).trim()), parseFloat(close), cleanChg(r[xi])]);
      }
    }
  }
  return rows;
}

const LATEST_GUESS = today;
const windowStart = (() => { const [y, m] = ym(LATEST_GUESS).split("-").map(Number); return m === 1 ? `${y - 3}-12` : `${y - 2}-${String(m - 1).padStart(2, "0")}`; })();
const curMonth = ym(today), prevMonth = addMonths(curMonth, -1);

// 工作清單：先把每檔「本月（月初幾天連上個月）」更新完，再慢慢補更早的月份
const jobs = [];
for (const c of codes) {
  const done = new Set(MONTHS[c] || []);
  const first = [...loadSeries(c).keys()].sort()[0];
  const startM = c === "0050" && first ? ym(first) : windowStart;
  jobs.push({ c, m: curMonth, prio: 0 });
  if (+today.slice(8) <= 7) jobs.push({ c, m: prevMonth, prio: 0 });
  for (let m = addMonths(curMonth, -1); m >= startM; m = addMonths(m, -1)) if (!done.has(m) && !(m === prevMonth && +today.slice(8) <= 7)) jobs.push({ c, m, prio: 1 });
}
jobs.sort((a, b) => a.prio - b.prio);
log(`名單 ${codes.length} 檔；要抓 ${jobs.filter(j => j.prio === 0).length} 個本月工作、${jobs.filter(j => j.prio === 1).length} 個補歷史工作（時間預算 ${MAX_MIN} 分鐘）`);

let fetched = 0, failed = 0, lastSave = Date.now();
const cache = {};
for (const j of jobs) {
  if (timeLeft() < 20e3) { log("時間預算用完，下次會接著補"); break; }
  const host = marketOf[j.c] === "TPEx" ? "TPEx" : "TWSE";
  if (blocked[host]) continue;
  try {
    const rows = await fetchMonth(j.c, j.m);
    const m = cache[j.c] ||= loadSeries(j.c);
    for (const r of rows) m.set(r[0], r);
    if (j.m < curMonth) (MONTHS[j.c] ||= []).push(j.m);
    fetched++;
  } catch (e) {
    failed++;
    if (e instanceof Blocked) { blocked[host] = true; log(`${host} 暫時被擋：${e.message}，這次不再抓 ${host}`); } else log(`${j.c} ${j.m} 失敗：${e.message}`);
  }
  if (Date.now() - lastSave > 60e3) { for (const c in cache) saveSeries(c, cache[c]); saveMonths(); lastSave = Date.now(); log(`進度：已抓 ${fetched} 個月份`); }
}
for (const c in cache) saveSeries(c, cache[c]);
saveMonths();
log(`抓資料結束：成功 ${fetched}、失敗 ${failed}`);

// ---------------------------------------------------------------- 除息資料
const divFile = path.join(CACHE, "divs_twse.csv");
const DIVS = new Map();   // `${code}|${iso}` → [前收, 息值]
// 先用 repo 裡已有的除息歷史（0050 從 2018 年起、其他 13 檔約 2 年）打底
{
  const rd = (f) => fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").map(l => l.trim().split(",")) : [];
  for (const p of rd(path.join(ROOT, "radar", "data", "dividends_twse.csv"))) if (p.length === 6) DIVS.set(`${p[1]}|${rocToIso(p[0].replace(/[年月]/g, "/").replace("日", ""))}`, [+p[2], +p[4]]);
  for (const p of rd(path.join(ROOT, "radar", "data", "0050_dividends_twse.csv"))) if (p.length === 3) DIVS.set(`0050|${rocToIso(p[0])}`, [+p[1], +p[2]]);
}
if (fs.existsSync(divFile)) for (const l of fs.readFileSync(divFile, "utf8").split("\n")) {
  const p = l.trim().split(","); if (p.length === 4) DIVS.set(`${p[0]}|${p[1]}`, [+p[2], +p[3]]);
}
if (!blocked.TWSE) {
  const startD = fs.existsSync(divFile) ? addDays(today, -45) : `${windowStart}-01`;
  for (let a = startD; a <= today; a = addDays(a, 45)) {
    const b = addDays(a, 44) > today ? today : addDays(a, 44);
    try {
      const js = await getJson(`https://www.twse.com.tw/exchangeReport/TWT49U?response=json&startDate=${a.replaceAll("-", "")}&endDate=${b.replaceAll("-", "")}`, "TWSE");
      if (js?.stat !== "OK" || !js.fields) continue;
      const F = js.fields, ix = ["資料日期", "股票代號", "除權息前收盤價", "權值+息值", "權/息"].map(k => F.indexOf(k));
      for (const r of js.data || []) {
        const v = ix.map(k => String(r[k]).replace(/,/g, "").trim());
        if (!/^00/.test(v[1]) || !v[4].includes("息")) continue;
        const [y, m, d] = v[0].match(/\d+/g).map(Number);
        DIVS.set(`${v[1]}|${rocToIso(`${y}/${m}/${d}`)}`, [parseFloat(v[2]), parseFloat(v[3])]);
      }
    } catch (e) { log(`除息資料 ${a} 失敗：${e.message}`); if (e instanceof Blocked) break; }
  }
  fs.writeFileSync(divFile, [...DIVS].map(([k, v]) => `${k.replace("|", ",")},${v[0]},${v[1]}`).join("\n") + "\n");
}
log(`證交所除息紀錄 ${DIVS.size} 筆`);

/** 沒有官方除息資料的（主要是上櫃）：除息日參考價 = 前收 − 息值，所以「收盤 − 漲跌 ≠ 前收」且差額小、不是整數倍 → 推算為除息 */
function inferDivs(code, rows) {
  const out = new Map();
  for (let i = 1; i < rows.length; i++) {
    const [d, close, ch] = rows[i], prev = rows[i - 1][1];
    if (DIVS.has(`${code}|${d}`) || String(ch).startsWith("X")) continue;
    const ref = close - parseFloat(ch), gap = prev - ref;
    if (gap > 0.006 && gap < 0.2 * prev && prev / ref < 1.5) out.set(`${code}|${d}`, [prev, Math.round(gap * 1e4) / 1e4]);
  }
  return out;
}

// ---------------------------------------------------------------- 計算
const series = {};
for (const c of codes) { const m = loadSeries(c); if (m.size) series[c] = [...m.values()].sort((a, b) => a[0] < b[0] ? -1 : 1); }
const zero = series["0050"] || Object.values(series)[0];
const LATEST = zero[zero.length - 1][0];
log(`最新交易日（以 0050 為準）：${LATEST}`);
const divs = new Map(DIVS);
let inferred = 0;
for (const c in series) for (const [k, v] of inferDivs(c, series[c])) { divs.set(k, v); inferred++; }
log(`從價格推算的除息 ${inferred} 筆`);

// 上櫃（以及證交所查不到的）除息日只標「除息」沒有金額 → 用 MoneyDJ 的配息歷史補（只有近兩年左右）；
// 還是對不上的除息日，就把那天以前的歷史截掉，從下一天開始算。
const djFile = path.join(CACHE, "divs_moneydj.json");
const DJ = fs.existsSync(djFile) ? JSON.parse(fs.readFileSync(djFile, "utf8")) : {};   // { code: { at: "2026-12-18", rows: [[除息日, 金額]] } }
async function fetchMoneyDJ(code) {
  await sleep(1500);
  const r = await fetch(`https://www.moneydj.com/ETF/X/Basic/Basic0005.xdjhtm?etfid=${code}.TW`, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`MoneyDJ HTTP ${r.status}`);
  const tok = (await r.text()).replace(/<[^>]+>/g, "|").split("|").map(x => x.trim()).filter(Boolean);
  const rows = [];
  for (let i = 0; i + 5 < tok.length; i++) {
    if (/^\d{4}\/\d{2}\/\d{2}$/.test(tok[i]) && /^\d{4}\/\d{2}\/\d{2}$/.test(tok[i + 1]) && /^[\d.]+$/.test(tok[i + 5])) rows.push([tok[i + 1].replaceAll("/", "-"), parseFloat(tok[i + 5])]);
  }
  return rows;
}
let trimmed = 0, djFetched = 0;
for (const c of Object.keys(series)) {
  let rows = series[c];
  const unexplained = () => rows.map((r, i) => [r, i]).filter(([r, i]) => i > 0 && String(r[2]).startsWith("X") && !DIVS.has(`${c}|${r[0]}`) && !inferredHas(c, r[0]));
  const inferredHas = (cc, d) => divs.has(`${cc}|${d}`);
  if (!unexplained().length) continue;
  if (!DJ[c] || DJ[c].at < addDays(today, -6)) {
    try { DJ[c] = { at: today, rows: await fetchMoneyDJ(c) }; djFetched++; } catch (e) { log(`${c} MoneyDJ 失敗：${e.message}`); }
  }
  for (const [r, i] of unexplained()) {
    const hit = (DJ[c]?.rows || []).find(x => x[0] === r[0]);
    if (hit) divs.set(`${c}|${r[0]}`, [rows[i - 1][1], hit[1]]);
  }
  const bad = unexplained();
  if (bad.length) { const cut = bad[bad.length - 1][1]; rows = rows.slice(cut); series[c] = rows; trimmed++; }
}
fs.writeFileSync(djFile, JSON.stringify(DJ));
log(`MoneyDJ 補除息：抓 ${djFetched} 檔；${trimmed} 檔因為更早的除息金額查不到，歷史截短`);

const levels = [], problems = [], radar = [];
const results = {};
for (const c of Object.keys(series)) {
  if (series[c][series[c].length - 1][0] !== LATEST) { problems.push(`${c}：最新資料是 ${series[c][series[c].length - 1][0]}，不是 ${LATEST}`); continue; }
  if (series[c][0][0] > addDays(LATEST, -365)) { problems.push(`${c}：歷史不到一年，不給等級`); continue; }
  const { out, problems: pr } = compute({ ...(series["0050"] ? { "0050": series["0050"] } : {}), [c]: series[c] }, divs, names, [c], LATEST);
  if (out[c]) results[c] = out[c]; else problems.push(...pr);
}
const page = forPage(results);
for (const c in page) {
  const o = page[c];
  levels.push([c, o.name, o.label, o.score, o.z, o.cur, o.latest]);
  if (RADAR14.includes(c)) radar.push({ code: c, name: o.name, kind: o.kind, latest: o.latest, score: o.score, label: o.label, z: o.z, cur: o.cur, data: o });
}
const noData = codes.filter(c => !series[c] || series[c].length < 30).length;
log(`算出 ${levels.length} 檔；算不出來 ${problems.length} 檔（另有 ${noData} 檔歷史資料還不夠）`);
for (const p of problems.slice(0, 15)) log("  ", p);
const dist = {}; for (const l of levels) dist[l[2]] = (dist[l[2]] || 0) + 1; log("等級分布：", JSON.stringify(dist));

// ---------------------------------------------------------------- 上傳
if (NO_UPLOAD) { log("--no-upload：不上傳"); process.exit(0); }
if (onlyCodes) { log("有指定 --codes：不上傳（避免蓋掉完整結果）"); process.exit(0); }
// 證交所被擋或大半抓失敗時，手上可能是舊快取：不上傳，免得舊結果蓋掉新的
if (blocked.TWSE || failed > fetched) { log("抓資料不完整（證交所被擋或多數失敗），不上傳"); process.exit(1); }
if (!levels.length) { log("沒有算出任何結果，不上傳"); process.exit(1); }
const key = (process.env.ETF_ADMIN_KEY || fs.readFileSync(KEY_FILE, "utf8")).trim();
// 推播用的卡片圖（失敗就不附，推播退回文字版）
let card = null;
try {
  const rows = radar.filter(r => r.latest === LATEST).sort((a, b) => b.score - a.score || a.z - b.z);
  const png = rows.length ? await renderCard({ day: LATEST, rows }) : null;
  card = png ? Buffer.from(png).toString("base64") : null;
  log(card ? `卡片圖 ${Math.round(card.length / 1024)} KB` : "卡片圖沒產生（沒有 Playwright 或沒有資料）");
} catch (e) { log("卡片圖產生失敗：", e.message || e); }
const res = await fetch(`${SITE}/api/radar-upload?key=${encodeURIComponent(key)}`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ day: LATEST, ranOn: today, levels, radar, problems, card, msg: `共 ${levels.length} 檔` }),
});
log("上傳結果：", res.status, (await res.text()).slice(0, 200));
process.exit(res.ok ? 0 : 1);
