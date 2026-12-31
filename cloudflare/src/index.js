// ETF 選股器 + ETF 回檔加碼雷達（Cloudflare Worker + D1）
// 跟「標案每日查詢」雲端版同樣的做法：電腦關機也會每天收盤後抓證交所資料、更新兩個頁面、Telegram 推播。
//
// 排程：週一到週五台灣時間 15:00～18:55 每 5 分鐘觸發一次（wrangler.toml 的 crons）。
// 每次只做一小段（免費方案每次 CPU 10ms），進度記在 D1 的 runs 表：
//   divs     抓證交所除權息結果（TWT49U）
//   screener 抓上市個股日成交（OpenAPI STOCK_DAY_ALL）→ 選股器資料、14 檔雷達 ETF 的今日收盤
//   gap      若發現少了某幾天，抓那幾檔的個股日成交（STOCK_DAY）補齊
//   calc     算雷達（一次幾檔）
//   notify   Telegram 推播
// 證交所今天沒有新資料（假日、颱風假）的話，到 18:50 就停止，不推播。
//
// 秘密（wrangler secret put）：ADMIN_KEY、TG_TOKEN、TG_CHAT_IDS（逗號分隔）
// 網址：/?key=ADMIN_KEY 狀態頁（之後同一台裝置會記住，不用再帶 key）；/radar 雷達；/screener 選股器；
//       /run 立即執行一段；/api/test-source 檢查連得到證交所；/api/test-telegram 送測試訊息

import { compute, forPage, CODES, rocToIso } from "./radar.js";
import { parseHolidays, FALLBACK } from "./holidays.js";
import RADAR_TPL from "../../radar/template.html";
import RADAR_JS from "../../radar/radar.js.txt";
import SCREENER_TPL from "../../screener/template.html";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
let TWSE = "https://www.twse.com.tw";
let OPENAPI = "https://openapi.twse.com.tw/v1";
const PAUSE_MS = 2500; // 證交所會擋太密集的請求

class RateLimited extends Error {}

// ---------------------------------------------------------------- 日期
const twNow = () => new Date(Date.now() + 8 * 3600e3);
const isoDay = (d) => d.toISOString().slice(0, 10);
function addDays(iso, n) { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return isoDay(d); }
const compact = (iso) => iso.replaceAll("-", "");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const WEEK = "日一二三四五六";

// ---------------------------------------------------------------- 證交所
async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "application/json" } });
  const text = await r.text();
  if (r.status === 429 || r.status === 403) throw new RateLimited(`證交所回應 HTTP ${r.status}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  try { return JSON.parse(text); } catch {
    // 被擋的時候證交所回的是網頁，不是 JSON
    throw new RateLimited("證交所回傳的不是資料（可能暫時被擋），稍後再試");
  }
}

/** 上市個股日成交（最新一個交易日）→ { day, rows: 跟 screener/data/etf.json 相同格式, raw: {code:[close, change]} } */
export function parseStockDayAll(list) {
  const f = (s) => { s = String(s ?? "").replace(/,/g, "").trim(); return s === "" || s === "--" ? null : parseFloat(s); };
  const i = (s) => { s = String(s ?? "").replace(/,/g, "").trim(); return s === "" || s === "--" ? 0 : parseInt(s, 10); };
  let day = null; const rows = [], raw = {};
  for (const r of list) {
    const code = String(r.Code || "").trim();
    if (!code.startsWith("00")) continue;
    if (!day && r.Date) day = rocToIso(`${String(r.Date).slice(0, -4)}/${String(r.Date).slice(-4, -2)}/${String(r.Date).slice(-2)}`);
    const close = f(r.ClosingPrice), change = f(r.Change) || 0;
    rows.push([code, String(r.Name || "").trim(), i(r.TradeVolume), i(r.TradeValue), close, change, i(r.Transaction)]);
    if (close !== null) raw[code] = [close, (change > 0 ? "+" : "") + change.toFixed(2)];
  }
  return { day, rows, raw };
}

/** 個股日成交（一個月）→ [[iso, close, chg]] */
export function parseStockDay(js) {
  if (!js || js.stat !== "OK" || !js.fields) return [];
  const ci = js.fields.indexOf("收盤價"), xi = js.fields.indexOf("漲跌價差");
  const out = [];
  for (const r of js.data || []) {
    const close = String(r[ci]).replace(/,/g, "").trim();
    if (close === "" || close === "--") continue;
    out.push([rocToIso(String(r[0]).trim()), parseFloat(close), String(r[xi]).replace(/[,\s]/g, "")]);
  }
  return out;
}

/** 除權除息計算結果表 → [[code, iso, 前收, 息值, 權/息]] */
export function parseTwt49u(js, codes) {
  if (!js || js.stat !== "OK" || !js.fields) return [];
  const F = js.fields, ix = ["資料日期", "股票代號", "除權息前收盤價", "權值+息值", "權/息"].map(k => F.indexOf(k));
  const out = [];
  for (const r of js.data || []) {
    const v = ix.map(k => String(r[k]).replace(/,/g, "").trim());
    if (!codes.includes(v[1]) || !v[4].includes("息")) continue;
    const [y, m, d] = v[0].match(/\d+/g).map(Number);
    out.push([v[1], rocToIso(`${y}/${m}/${d}`), parseFloat(v[2]), parseFloat(v[3]), v[4]]);
  }
  return out;
}

// ---------------------------------------------------------------- 每日工作
async function getRun(env, day) { return await env.DB.prepare("SELECT * FROM runs WHERE day=?").bind(day).first(); }
async function setRun(env, day, fields) {
  const ks = Object.keys(fields);
  await env.DB.prepare(`UPDATE runs SET ${ks.map(k => k + "=?").join(",")} WHERE day=?`).bind(...ks.map(k => fields[k]), day).run();
}
async function addError(env, day, msg) {
  const r = await getRun(env, day);
  const errs = JSON.parse(r.errors || "[]"); errs.push(msg);
  await setRun(env, day, { errors: JSON.stringify(errs.slice(-30)) });
}

/** 一次排程觸發：做一段工作。回傳狀態文字 */
export async function tick(env, { force = false } = {}) {
  const now = twNow(), today = isoDay(now);
  const lastChance = now.toISOString().slice(11, 16) >= (env.LAST_TICK || "18:50");
  let run = await getRun(env, today);
  if (run && ["done", "closed"].includes(run.stage) && !force) return run.stage === "done" ? "今天已完成" : "今天沒有交易資料";
  if (!run || (force && ["done", "closed"].includes(run.stage))) {
    await env.DB.prepare("INSERT OR REPLACE INTO runs (day, stage, started_at, errors, gaps, done_codes, tg_tries) VALUES (?, 'divs', ?, '[]', '[]', '[]', 0)")
      .bind(today, new Date().toISOString()).run();
    run = await getRun(env, today);
  }
  try {
    if (run.stage === "divs") {
      const js = await getJson(`${TWSE}/exchangeReport/TWT49U?response=json&startDate=${compact(addDays(today, -45))}&endDate=${compact(today)}`);
      const rows = parseTwt49u(js, CODES);
      if (rows.length) await env.DB.batch(rows.map(r => env.DB.prepare("INSERT OR REPLACE INTO divs (code, d, preclose, value, kind) VALUES (?,?,?,?,?)").bind(...r)));
      await setRun(env, today, { stage: "screener" });
      run.stage = "screener";
    }
    if (run.stage === "screener") return await stageScreener(env, today, lastChance);
    if (run.stage === "gap") return await stageGap(env, today, lastChance);
    if (run.stage === "calc") return await stageCalc(env, today);
    if (run.stage === "notify") return await stageNotify(env, today);
    return `階段 ${run.stage}`;
  } catch (e) {
    if (e instanceof RateLimited) return `${e.message}，5 分鐘後再試`;
    await addError(env, today, `${run.stage}：${e.message || e}`);
    if (lastChance && run.stage !== "notify") { await setRun(env, today, { stage: "notify" }); return await stageNotify(env, today); }
    return `${run.stage} 失敗：${e.message || e}（5 分鐘後再試）`;
  }
}

async function stageScreener(env, today, lastChance) {
  const list = await getJson(`${OPENAPI}/exchangeReport/STOCK_DAY_ALL`);
  const { day, rows, raw } = parseStockDayAll(list);
  if (day !== today) {
    // 證交所整批資料（STOCK_DAY_ALL）常比當天晚一天才更新。改用 0050 單檔日成交確認今天有沒有開盤：
    // 有的話改走「補資料」流程，抓 14 檔雷達 ETF 當月的單檔日成交，當天就能算雷達、推播。
    const probe = parseStockDay(await getJson(`${TWSE}/exchangeReport/STOCK_DAY?response=json&date=${compact(today.slice(0, 7) + "-01")}&stockNo=0050`));
    if (!probe.some(r => r[0] === today)) {
      if (lastChance) { await setRun(env, today, { stage: "closed", finished_at: new Date().toISOString(), msg: `證交所最新資料是 ${day}，今天沒有交易資料` }); return "今天沒有交易資料，停止"; }
      return `證交所資料還是 ${day}，稍後再試`;
    }
    const stmts = [];
    if (day > ((await env.DB.prepare("SELECT MAX(day) d FROM screener").first())?.d || "")) // 整批資料雖晚一天，仍更新選股器
      stmts.push(env.DB.prepare("INSERT OR REPLACE INTO screener (day, data, at) VALUES (?,?,?)").bind(day, JSON.stringify(rows), new Date().toISOString()));
    const prev = (await env.DB.prepare("SELECT code, MAX(d) d FROM prices WHERE d < ? GROUP BY code").bind(today).all()).results;
    const prevBy = Object.fromEntries(prev.map(r => [r.code, r.d]));
    const gaps = [];
    for (const c of CODES) {
      let ym = (prevBy[c] || addDays(today, -40)).slice(0, 7);
      const end = today.slice(0, 7);
      for (let n = 0; ym <= end && n < 3; n++) { gaps.push([c, ym]); ym = addDays(ym + "-28", 7).slice(0, 7); }
    }
    if (stmts.length) await env.DB.batch(stmts);
    await setRun(env, today, { stage: "gap", gaps: JSON.stringify(gaps), msg: `整批資料還是 ${day}，改用單檔日成交（${CODES.length} 檔）` });
    return `整批資料還是 ${day}，但今天有開盤：改用單檔日成交補資料（${gaps.length} 個月份）`;
  }
  // 選股器資料
  const stmts = [env.DB.prepare("INSERT OR REPLACE INTO screener (day, data, at) VALUES (?,?,?)").bind(day, JSON.stringify(rows), new Date().toISOString())];
  // 14 檔雷達 ETF：今天的收盤，順便檢查跟資料庫最後一天接不接得上
  const prev = (await env.DB.prepare(`SELECT p.code, p.d, p.close FROM prices p JOIN (SELECT code, MAX(d) md FROM prices WHERE d < ? GROUP BY code) m
     ON p.code = m.code AND p.d = m.md`).bind(today).all()).results;
  const prevBy = Object.fromEntries(prev.map(r => [r.code, r]));
  const divToday = Object.fromEntries((await env.DB.prepare("SELECT code, value FROM divs WHERE d=?").bind(today).all()).results.map(r => [r.code, r.value]));
  const gaps = [];
  for (const c of CODES) {
    if (!raw[c]) continue;
    const [close, chg] = raw[c];
    stmts.push(env.DB.prepare("INSERT OR REPLACE INTO prices (code, d, close, chg) VALUES (?,?,?,?)").bind(c, today, close, chg));
    const p = prevBy[c];
    const ref = close - parseFloat(chg), expect = p ? p.close - (divToday[c] || 0) : null;
    if (!p || Math.abs(ref - expect) > 0.006) {
      // 接不上：可能漏了幾天，也可能是分割。抓從上一筆那個月到這個月的完整日成交
      let ym = (p ? p.d : addDays(today, -40)).slice(0, 7);
      const end = today.slice(0, 7);
      for (let n = 0; ym <= end && n < 3; n++) { gaps.push([c, ym]); ym = addDays(ym + "-28", 7).slice(0, 7); }
    }
  }
  await env.DB.batch(stmts);
  const up = rows.filter(r => r[5] > 0).length, down = rows.filter(r => r[5] < 0).length;
  const value = rows.reduce((s, r) => s + r[3], 0);
  await setRun(env, today, { stage: gaps.length ? "gap" : "calc", gaps: JSON.stringify(gaps), msg: `ETF ${rows.length} 檔：上漲 ${up}、下跌 ${down}，成交金額 ${(value / 1e8).toFixed(1)} 億` });
  return `選股器已更新（${rows.length} 檔）${gaps.length ? `，有 ${gaps.length} 個月份要補資料` : ""}`;
}

async function stageGap(env, today, lastChance) {
  const run = await getRun(env, today);
  let gaps = JSON.parse(run.gaps || "[]"), n = 0;
  const max = +(env.MAX_FETCH || 8);
  while (gaps.length && n < max) {
    const [c, ym] = gaps[0];
    if (n) await sleep(PAUSE_MS);
    let rows;
    try { rows = parseStockDay(await getJson(`${TWSE}/exchangeReport/STOCK_DAY?response=json&date=${ym.replace("-", "")}01&stockNo=${c}`)); }
    catch (e) {
      await setRun(env, today, { gaps: JSON.stringify(gaps) });
      if (e instanceof RateLimited && !lastChance) return `補資料暫停：${e.message}`;
      throw e;
    }
    if (rows.length) await env.DB.batch(rows.map(r => env.DB.prepare("INSERT OR REPLACE INTO prices (code, d, close, chg) VALUES (?,?,?,?)").bind(c, ...r)));
    gaps.shift(); n++;
  }
  await setRun(env, today, { gaps: JSON.stringify(gaps), stage: gaps.length ? "gap" : "calc" });
  return `補了 ${n} 個月份，還剩 ${gaps.length}`;
}

async function stageCalc(env, today) {
  const run = await getRun(env, today);
  const done = JSON.parse(run.done_codes || "[]");
  const todo = CODES.filter(c => !done.includes(c));
  // 0050 有 8 年資料，單獨算；其他一次算幾檔（免費方案 CPU 10ms）
  const batch = todo[0] === "0050" ? ["0050"] : todo.slice(0, +(env.CALC_BATCH || 3));
  const scr = await env.DB.prepare("SELECT data FROM screener ORDER BY day DESC LIMIT 1").first();
  const names = Object.fromEntries(JSON.parse(scr ? scr.data : "[]").map(r => [r[0], r[1]]));
  const cut = `${+today.slice(0, 4) - 3}-${today.slice(5, 7)}-01`; // 非 0050 只需要近 2 年多；計算時會再切一次
  const q = await env.DB.batch(batch.flatMap(c => [
    env.DB.prepare("SELECT d, close, chg FROM prices WHERE code=? AND d>=? ORDER BY d").bind(c, c === "0050" ? "1900-01-01" : cut),
    env.DB.prepare("SELECT d, preclose, value FROM divs WHERE code=?").bind(c),
  ]));
  const series = {}, divs = new Map();
  batch.forEach((c, k) => {
    series[c] = q[2 * k].results.map(r => [r.d, r.close, r.chg]);
    for (const r of q[2 * k + 1].results) divs.set(`${c}|${r.d}`, [r.preclose, r.value]);
  });
  const { out, problems } = compute(series, divs, names, batch, today);
  const page = forPage(out);
  const stmts = Object.keys(page).map(c => {
    const o = page[c];
    return env.DB.prepare("INSERT OR REPLACE INTO radar (code, data, latest, name, kind, score, label, z, cur, at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(c, JSON.stringify(o), o.latest, o.name, o.kind, o.score, o.label, o.z, o.cur, new Date().toISOString());
  });
  if (stmts.length) await env.DB.batch(stmts);
  for (const p of problems) await addError(env, today, `雷達 ${p}`);
  const left = todo.length - batch.length;
  await setRun(env, today, { done_codes: JSON.stringify(done.concat(batch)), stage: left ? "calc" : "notify" });
  return `雷達算好 ${batch.join("、")}${problems.length ? `（${problems.length} 檔有問題）` : ""}，還剩 ${left} 檔`;
}

async function stageNotify(env, today) {
  const run = await getRun(env, today);
  const rows = (await env.DB.prepare("SELECT code, name, kind, score, label, z, cur, latest FROM radar").all()).results;
  const errors = JSON.parse(run.errors || "[]");
  const ok = env.TG_ENABLED === "0" ? true : await tgSend(env, dailyText(env, today, run, rows, errors));
  const tries = (run.tg_tries || 0) + 1, giveUp = !ok && tries >= 3;
  await setRun(env, today, { tg_tries: tries, finished_at: run.finished_at || new Date().toISOString(),
    notified_at: ok || giveUp ? new Date().toISOString() : null, stage: ok || giveUp ? "done" : "notify" });
  if (!ok) await addError(env, today, `Telegram 傳送失敗（第 ${tries} 次）`);
  return ok ? "已推播" : `Telegram 傳送失敗（第 ${tries} 次）`;
}

// ---------------------------------------------------------------- 電腦上傳 + 每天一次推播
// 全部 ETF 的雷達在電腦上算（radar/local/run.mjs），算完 POST 到 /api/radar-upload。
// Worker 週一到週五早上 08:00（台灣）只做一件事：有新上傳的結果就推播；上一個交易日晚上電腦沒跑就推播提醒（週末、休市日不提醒）。
async function ensureTables(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS levels (code TEXT PRIMARY KEY, name TEXT, label TEXT, score INTEGER, z REAL, cur REAL, latest TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS uploads (day TEXT PRIMARY KEY, uploaded_at TEXT, notified_at TEXT, n INTEGER, msg TEXT, problems TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS cards (day TEXT PRIMARY KEY, png TEXT)"),
  ]);
}

/** body: { day, ranOn, levels:[[code,name,label,score,z,cur,latest]], radar:[{code,name,kind,latest,score,label,z,cur,data}], msg, problems:[] } */
async function radarUpload(env, b) {
  await ensureTables(env);
  const now = new Date().toISOString(), ranOn = b.ranOn || isoDay(twNow());
  const stmts = [env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('last_run', ?)").bind(ranOn)];
  if (b.day && Array.isArray(b.levels) && b.levels.length) {
    for (const l of b.levels) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO levels (code, name, label, score, z, cur, latest) VALUES (?,?,?,?,?,?,?)").bind(...l));
    for (const r of b.radar || []) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO radar (code, data, latest, name, kind, score, label, z, cur, at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(r.code, JSON.stringify(r.data), r.latest, r.name, r.kind, r.score, r.label, r.z, r.cur, now));
    stmts.push(env.DB.prepare(`INSERT INTO uploads (day, uploaded_at, n, msg, problems) VALUES (?,?,?,?,?)
      ON CONFLICT(day) DO UPDATE SET uploaded_at=excluded.uploaded_at, n=excluded.n, msg=excluded.msg, problems=excluded.problems`)
      .bind(b.day, now, b.levels.length, b.msg || "", JSON.stringify((b.problems || []).slice(0, 60))));
    if (b.card) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO cards (day, png) VALUES (?,?)").bind(b.day, b.card));
  }
  for (let i = 0; i < stmts.length; i += 400) await env.DB.batch(stmts.slice(i, i + 400));
  return Response.json({ ok: true, day: b.day || null, levels: (b.levels || []).length, radar: (b.radar || []).length });
}

const isWeekend = (iso) => [0, 6].includes(new Date(iso + "T00:00:00Z").getUTCDay()); // 0=週日、6=週六

/** 某年度的台股休市日：先問證交所（成功就存進 D1），問不到用上次存的，再沒有用程式內建名單 */
async function holidaysOf(env, year) {
  const k = `holidays_${year}`;
  try {
    const list = parseHolidays(await getJson(`${TWSE}/rwd/zh/holidaySchedule/holidaySchedule?response=json&date=${year}0101`), year);
    if (list.length) {
      await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(k, JSON.stringify(list)).run();
      return list;
    }
  } catch (e) { console.log(`休市日查詢失敗（${year}）：${e.message || e}`); }
  const saved = (await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(k).first())?.v;
  return saved ? JSON.parse(saved) : FALLBACK[year] || [];
}

export async function dailyPush(env, { force = false } = {}) {
  await ensureTables(env);
  const up = await env.DB.prepare("SELECT * FROM uploads ORDER BY day DESC LIMIT 1").first();
  const lastRun = (await env.DB.prepare("SELECT v FROM meta WHERE k='last_run'").first())?.v || "";
  const today = isoDay(twNow());
  // 六日和國定假日不推播；沒推的結果留到下一個交易日早上再推
  if (!force && (isWeekend(today) || (await holidaysOf(env, +today.slice(0, 4))).includes(today)))
    return "今天休市，不推播（未推的結果留到下一個交易日）";
  if (up && (!up.notified_at || force)) {
    const rows = (await env.DB.prepare("SELECT code, name, kind, score, label, z, cur, latest FROM radar").all()).results;
    const nLv = (await env.DB.prepare("SELECT COUNT(*) n FROM levels").first()).n;
    const run = { msg: `共算出 ${nLv} 檔 ETF 的罕見度（篩選器「罕見」欄）` };
    const errs = JSON.parse(up.problems || "[]").length ? [`${JSON.parse(up.problems).length} 檔算不出來（資料不足或除息資料對不上）`] : [];
    const card = (await env.DB.prepare("SELECT png FROM cards WHERE day=?").bind(up.day).first())?.png;
    let ok;
    if (env.TG_ENABLED === "0") ok = true;
    else if (card && await tgSendPhoto(env, Uint8Array.from(atob(card), c => c.charCodeAt(0)), dailyCaption(env, up.day, rows))) ok = true;
    else ok = await tgSend(env, dailyText(env, up.day, run, rows, errs));
    if (ok) await env.DB.prepare("UPDATE uploads SET notified_at=? WHERE day=?").bind(new Date().toISOString(), up.day).run();
    return ok ? `已推播 ${up.day}` : "Telegram 傳送失敗";
  }
  if (isWeekend(today)) return "週末沒開盤，不檢查電腦有沒有更新";
  // 上一個平日晚上有跑就一定沒事，不用查休市日
  let prevTradingDay = addDays(today, -1);
  while (isWeekend(prevTradingDay)) prevTradingDay = addDays(prevTradingDay, -1);
  if (lastRun >= prevTradingDay) return "沒有新資料（休市日），不推播";
  const years = {};
  const closed = async (d) => isWeekend(d) || (years[d.slice(0, 4)] ||= await holidaysOf(env, +d.slice(0, 4))).includes(d);
  if (await closed(today)) return "今天休市，不檢查電腦有沒有更新";
  while (await closed(prevTradingDay)) prevTradingDay = addDays(prevTradingDay, -1);
  if (lastRun < prevTradingDay) {
    const ok = env.TG_ENABLED === "0" ? true : await tgSend(env, `⚠️ <b>ETF 雷達昨晚沒有更新</b>\n雲端最後一次上傳是 ${esc(lastRun || "從未")}，請到 GitHub → Actions → daily 查看這次執行為何沒有上傳。`);
    return ok ? "已推播（昨晚沒更新提醒）" : "Telegram 傳送失敗";
  }
  return "沒有新資料（休市日），不推播";
}

// ---------------------------------------------------------------- Telegram
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pc = (x) => (x > 0 ? "+" : "") + (x * 100).toFixed(1) + "%";
const LV = { "常見": 0, "少見": 1, "稀少": 2, "極罕見": 3 };

export function dailyText(env, today, run, rows, errors) {
  const [, m, d] = today.split("-").map(Number);
  const w = WEEK[new Date(today + "T00:00:00Z").getUTCDay()];
  const fresh = rows.filter(r => r.latest === today).sort((a, b) => b.score - a.score || a.z - b.z);
  const hit = fresh.filter(r => LV[r.label] >= 2);
  const L = [`<b>ETF 回檔雷達　${m}/${d}（${w}）收盤</b>`];
  L.push(hit.length ? `${hit.length} 檔跌到「稀少」以上，${esc(hit[0].code)} 分數最高` : "沒有 ETF 跌到「稀少」等級");
  L.push("");
  for (const r of fresh) {
    const mark = LV[r.label] >= 2 ? "🔴" : LV[r.label] === 1 ? "🟡" : "⚪";
    L.push(`${mark} <b>${r.score}</b> ${esc(r.label)}｜${esc(r.code)} ${esc(r.name)}　10日 ${pc(r.cur)}`);
  }
  if (run.msg) { L.push(""); L.push(`選股器：${esc(run.msg)}`); }
  if (env.SITE_URL) { L.push(""); L.push(`${esc(env.SITE_URL)}/radar`); }
  const stale = rows.filter(r => r.latest !== today).map(r => r.code);
  if (stale.length) L.push(`⚠️ 今天沒更新到：${esc(stale.join("、"))}`);
  for (const e of errors.filter(e => !e.startsWith("Telegram"))) L.push(`⚠️ ${esc(e)}`);
  L.push("");
  L.push("<i>收盤統計，不是投資建議</i>");
  return L.join("\n");
}

async function tgSend(env, text) {
  const token = env.TG_TOKEN;
  const ids = String(env.TG_CHAT_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!token || !ids.length) { console.log("Telegram 未設定 TG_TOKEN / TG_CHAT_IDS"); return false; }
  let okAll = true;
  for (const cid of ids) {
    const body = JSON.stringify({ chat_id: cid, text: text.slice(0, 4000), parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    const url = `${env.TG_API || "https://api.telegram.org"}/bot${token}/sendMessage`;
    let r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      await sleep(Math.min((j.parameters || {}).retry_after || 5, 30) * 1000);
      r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    }
    if (!r.ok) { okAll = false; console.log(`Telegram 傳送失敗 …${cid.slice(-4)} HTTP ${r.status}`); }
  }
  return okAll;
}

/** 圖片推播的說明文字（照片的 caption，最多 1024 字元）：只放標題、摘要、連結 */
function dailyCaption(env, day, rows) {
  const [, m, d] = day.split("-").map(Number);
  const w = WEEK[new Date(day + "T00:00:00Z").getUTCDay()];
  const hit = rows.filter(r => r.latest === day && LV[r.label] >= 2);
  const L = [`<b>ETF 回檔雷達　${m}/${d}（${w}）收盤</b>`];
  L.push(hit.length ? `${hit.length} 檔跌到「稀少」以上，${esc(hit[0].code)} 分數最高` : "沒有 ETF 跌到「稀少」等級");
  if (env.SITE_URL) L.push(`${esc(env.SITE_URL)}/radar`);
  L.push("<i>收盤統計，不是投資建議</i>");
  return L.join("\n").slice(0, 1024);
}

/** 用 sendPhoto 發圖片；失敗（或沒有圖）回傳 false，由呼叫端改用文字 */
async function tgSendPhoto(env, png, caption) {
  const token = env.TG_TOKEN;
  const ids = String(env.TG_CHAT_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!token || !ids.length) return false;
  let okAll = true;
  for (const cid of ids) {
    const url = `${env.TG_API || "https://api.telegram.org"}/bot${token}/sendPhoto`;
    const send = () => {
      const f = new FormData();
      f.append("chat_id", cid); f.append("caption", caption); f.append("parse_mode", "HTML");
      f.append("photo", new Blob([png], { type: "image/png" }), "radar.png");
      return fetch(url, { method: "POST", body: f });
    };
    let r = await send();
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      await sleep(Math.min((j.parameters || {}).retry_after || 5, 30) * 1000);
      r = await send();
    }
    if (!r.ok) { okAll = false; console.log(`Telegram 圖片傳送失敗 …${cid.slice(-4)} HTTP ${r.status}`); }
  }
  return okAll;
}

// ---------------------------------------------------------------- 網頁
function page(title, body) {
  return new Response(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font-family:"Microsoft JhengHei",system-ui,sans-serif;margin:16px;font-size:15px;color:#222;max-width:900px}
table{border-collapse:collapse;width:100%;margin:8px 0 20px}td,th{border:1px solid #ccc;padding:4px 6px;vertical-align:top;text-align:left}
th{background:#f3f3f3}a.btn{display:inline-block;padding:6px 12px;border:1px solid #888;border-radius:6px;text-decoration:none;color:#222;margin-right:6px}
small{color:#666}</style><h2>${esc(title)}</h2>${body}</html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function statusPage(env) {
  const runs = (await env.DB.prepare("SELECT * FROM runs ORDER BY day DESC LIMIT 14").all()).results;
  const radar = (await env.DB.prepare("SELECT code, name, score, label, cur, latest FROM radar ORDER BY score DESC, z").all()).results;
  const scr = await env.DB.prepare("SELECT day FROM screener ORDER BY day DESC LIMIT 1").first();
  return page("ETF 工具（雲端）", `
<p><a class="btn" href="/radar">回檔加碼雷達</a><a class="btn" href="/screener">選股器</a><a class="btn" href="/run">立即執行一段</a></p>
<p><small>選股器資料：${esc(scr ? scr.day : "沒有")}　雷達最新：${esc(radar.map(r => r.latest).sort().pop() || "沒有")}</small></p>
<h3>最近執行</h3><table><tr><th>日期</th><th>階段</th><th>完成</th><th>推播</th><th>說明</th><th>錯誤</th></tr>
${runs.map(r => `<tr><td>${esc(r.day)}</td><td>${esc(r.stage)}</td><td>${r.finished_at ? new Date(Date.parse(r.finished_at) + 8 * 3600e3).toISOString().slice(11, 16) : ""}</td><td>${r.notified_at ? "✅" : ""}</td><td>${esc(r.msg || "")}</td><td>${esc(JSON.parse(r.errors || "[]").join("；"))}</td></tr>`).join("")}</table>
<h3>雷達</h3><table><tr><th>分數</th><th>等級</th><th>ETF</th><th>10 日</th><th>資料日</th></tr>
${radar.map(r => `<tr><td>${r.score}</td><td>${esc(r.label)}</td><td>${esc(r.code)} ${esc(r.name)}</td><td>${pc(r.cur)}</td><td>${esc(r.latest)}</td></tr>`).join("")}</table>`);
}

async function radarPage(env) {
  const rows = (await env.DB.prepare("SELECT code, data FROM radar").all()).results;
  const by = Object.fromEntries(rows.map(r => [r.code, r.data]));
  const data = "{" + CODES.filter(c => by[c]).map(c => JSON.stringify(c) + ":" + by[c]).join(",") + "}";
  const t = RADAR_TPL.slice(0, RADAR_TPL.indexOf("<script>\n{")) + RADAR_JS;
  return new Response(t.replace("__DATA__", data), { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function screenerPage(env) {
  const r = await env.DB.prepare("SELECT day, data FROM screener ORDER BY day DESC LIMIT 1").first();
  if (!r) return page("選股器", "<p>還沒有資料</p>");
  return new Response(SCREENER_TPL.replace("__DATE__", r.day).replace("__DATA__", r.data), { headers: { "content-type": "text/html; charset=utf-8" } });
}

// ---------------------------------------------------------------- 登入：網址帶 ?key= 一次，之後用 cookie
function authed(env, url, req) {
  if (!env.ADMIN_KEY) return false;
  if (url.searchParams.get("key") === env.ADMIN_KEY) return true;
  const ck = (req.headers.get("cookie") || "").match(/(?:^|;\s*)etfk=([^;]+)/);
  return !!ck && decodeURIComponent(ck[1]) === env.ADMIN_KEY;
}
function withCookie(res, env, url) {
  if (url.searchParams.get("key") !== env.ADMIN_KEY) return res;
  const r = new Response(res.body, res);
  r.headers.append("set-cookie", `etfk=${encodeURIComponent(env.ADMIN_KEY)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`);
  return r;
}

export default {
  async scheduled(event, env, ctx) {
    if (env.TWSE_BASE) TWSE = env.TWSE_BASE;
    if (env.OPENAPI_BASE) OPENAPI = env.OPENAPI_BASE;
    try { console.log(await dailyPush(env)); } catch (e) { console.log("排程失敗：" + (e.stack || e)); }
  },

  async fetch(req, env, ctx) {
    if (env.TWSE_BASE) TWSE = env.TWSE_BASE;
    if (env.OPENAPI_BASE) OPENAPI = env.OPENAPI_BASE;
    const url = new URL(req.url);
    // 公開唯讀：各 ETF 的雷達等級（給 ETF 篩選器網頁的「罕見」欄使用，不需 key）
    if (url.pathname === "/api/radar-levels") {
      const cors = { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" };
      if (req.method === "OPTIONS") return new Response(null, { headers: { ...cors, "access-control-allow-methods": "GET" } });
      await ensureTables(env);
      // levels（電腦上傳的全部 ETF）優先，沒有的再用雷達 14 檔的資料補
      const rs = (await env.DB.prepare("SELECT code, label, score, z, latest FROM radar UNION ALL SELECT code, label, score, z, latest FROM levels").all()).results;
      return Response.json({ levels: Object.fromEntries(rs.map(r => [r.code, { label: r.label, score: r.score, z: r.z, latest: r.latest }])) }, { headers: cors });
    }
    if (!authed(env, url, req)) return new Response("需要 key：第一次請用 /?key=你設定的 ADMIN_KEY 開啟", { status: 401, headers: { "content-type": "text/plain; charset=utf-8" } });
    let res;
    try {
      if (url.pathname === "/") res = await statusPage(env);
      else if (url.pathname === "/radar") res = await radarPage(env);
      else if (url.pathname === "/screener") res = await screenerPage(env);
      else if (url.pathname === "/api/radar-upload" && req.method === "POST") res = await radarUpload(env, await req.json());
      else if (url.pathname === "/api/push-now") res = Response.json({ result: await dailyPush(env, { force: url.searchParams.get("force") === "1" }) });
      else if (url.pathname === "/run") {
        const msg = await tick(env, { force: url.searchParams.get("force") === "1" });
        res = page("執行", `<p>${esc(msg)}</p><p><a class="btn" href="/run">繼續下一段</a><a class="btn" href="/">回狀態頁</a></p>
<p><small>每按一次做一段；「今天已完成」後要重跑，用 /run?force=1。</small></p>`);
      } else if (url.pathname === "/api/test-source") {
        const out = {};
        for (const [k, u] of [["STOCK_DAY_ALL", `${OPENAPI}/exchangeReport/STOCK_DAY_ALL`], ["STOCK_DAY", `${TWSE}/exchangeReport/STOCK_DAY?response=json&date=${compact(isoDay(twNow()))}&stockNo=0050`]]) {
          try { const r = await fetch(u, { headers: { "User-Agent": UA } }); const t = await r.text(); out[k] = `HTTP ${r.status}，${t.length} 字元，開頭：${t.slice(0, 80)}`; }
          catch (e) { out[k] = "連線失敗：" + e.message; }
          await sleep(1000);
        }
        res = Response.json(out);
      } else if (url.pathname === "/api/test-telegram") {
        res = Response.json({ ok: await tgSend(env, "ETF 工具 Telegram 測試訊息") });
      } else res = new Response("找不到", { status: 404 });
    } catch (e) {
      res = page("錯誤", `<pre>${esc(e.stack || e)}</pre>`);
    }
    return withCookie(res, env, url);
  },
};

