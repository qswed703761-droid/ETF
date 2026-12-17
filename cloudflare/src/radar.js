// ETF 回檔加碼雷達：計算（從 radar/calc_radar.py 逐行移植，結果要跟 Python 版一樣）
// 輸入：
//   series: { code: [["2026-12-16", 收盤價(number), 漲跌價差(string，除息日可能是 "X0.00")], ...] }  依日期排序
//   divs:   Map  "code|YYYY-MM-DD" -> [除息前收盤價, 息值]
//   names:  { code: 名稱 }
// 輸出：跟 radar/data/multi.json 相同結構的物件；problems 陣列記錄無法計算的 ETF

export const CODES = ["0050", "006208", "0052", "009816", "0056", "00878", "00919", "00929", "00918",
  "00713", "00981A", "00406A", "00631L", "00632R"];
export const KIND = {
  "0050": "市值型", "006208": "市值型", "0052": "市值型", "009816": "市值型",
  "0056": "高股息", "00878": "高股息", "00919": "高股息", "00929": "高股息", "00918": "高股息", "00713": "高股息",
  "00981A": "主動式", "00406A": "主動式", "00631L": "槓桿", "00632R": "反向",
};
const AMT = 5000;

// ---- 日期：用「1970-01-01 起第幾天」的整數計算（比 Date 物件快很多，免費方案 CPU 只有 10ms）
const DAY = 1;
export function rocToIso(s) {
  const [y, m, d] = s.split("/").map(Number);
  return `${y + 1911}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const ymd = (y, m, d) => Date.UTC(y, m - 1, d) / 86400e3;
const t = (s) => ymd(+s.slice(0, 4), +s.slice(5, 7), +s.slice(8, 10));
const iso = (n) => new Date(n * 86400e3).toISOString().slice(0, 10);
const parts = (n) => { const d = new Date(n * 86400e3); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]; };

// ---- 跟 Python 一樣的數學
// Python 3.12+ 的 sum() 對浮點數用 Neumaier 補償加總
function psum(a) {
  let s = 0, c = 0;
  for (const x of a) {
    const tt = s + x;
    if (Math.abs(s) >= Math.abs(x)) c += (s - tt) + x; else c += (x - tt) + s;
    s = tt;
  }
  return s + c;
}
// statistics.mean / pstdev 用精確分數計算；這裡用 Shewchuk 精確加總近似（差異在最後一位以內）
function fsum(a) {
  const p = [];
  for (let x of a) {
    let i = 0;
    for (let y of p) {
      if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
      const hi = x + y, lo = y - (hi - x);
      if (lo) p[i++] = lo;
      x = hi;
    }
    p.length = i; p.push(x);
  }
  return p.reduce((u, v) => u + v, 0);
}
const mean = (a) => fsum(a) / a.length;
function pstdev(a) { const m = mean(a); return Math.sqrt(fsum(a.map(x => (x - m) * (x - m))) / a.length); }
function median(a) { const s = [...a].sort((x, y) => x - y), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }
// Python round(x)：一半時取偶數
function pround(x) { const f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); }
const r2 = (x) => Number(x.toFixed(2));

export function compute(series, divs, names, codes = CODES, latestIso = null) {
  // latestIso：最新交易日（Worker 分批計算時傳入；沒給就用 0050 最後一天，跟 Python 版一樣）
  const LATEST = t(latestIso || series["0050"][series["0050"].length - 1][0]);
  const [Ly, Lm, Ld] = parts(LATEST);
  const W0 = ymd(Ly - 2, Lm, 10);                                       // 2 年視窗起點
  const CUT = Lm === 1 ? ymd(Ly - 3, 12, 1) : ymd(Ly - 2, Lm - 1, 1);   // 非 0050 只取視窗前一個月起
  const E0 = ymd(Ly - 8, Lm, Ld);
  const out = {}, problems = [];
  for (const c of codes) {
    try { out[c] = one(c); } catch (e) { problems.push(`${c}：${e.message}`); }
  }
  return { out, problems, latest: iso(LATEST) };

  function one(c) {
    let rows = series[c] || [];
    let dates = rows.map(r => t(r[0]));
    if (c !== "0050") { const k = dates.findIndex(d => d >= CUT); rows = k < 0 ? [] : rows.slice(k); dates = k < 0 ? [] : dates.slice(k); }
    if (rows.length < 30) throw new Error("資料不足");
    const isos = rows.map(r => r[0]), close = rows.map(r => r[1]);
    const tr = [1.0], events = [];
    for (let i = 1; i < rows.length; i++) {
      let prev = close[i - 1]; const ch = String(rows[i][2]); let dv = 0;
      const dk = `${c}|${isos[i]}`;
      if (divs.has(dk)) {
        const [pcb, v] = divs.get(dk); dv = v;
        if (Math.abs(pcb - prev) > 1e-6) throw new Error(`${isos[i]} 除息前收盤 ${pcb} 跟前一天收盤 ${prev} 對不上`);
        events.push(["div", isos[i], dv]);
      } else if (ch.startsWith("X")) {
        throw new Error(`${isos[i]} 有除權息但沒有除息資料`);
      } else {
        const ref = close[i] - parseFloat(ch);
        if (Math.abs(ref - prev) > 0.006) {
          const k = prev / ref;
          const kk = k > 1 ? pround(k) : 1 / pround(1 / k);
          if (!(Math.abs(k - kk) / kk < 0.003)) throw new Error(`${isos[i]} 價格跳動看不出是分割（前收 ${prev}、參考價 ${ref.toFixed(2)}）`);
          prev = prev / kk; events.push(["split", isos[i], kk]);
        }
      }
      tr.push(tr[tr.length - 1] * (close[i] + dv) / prev);
    }
    const N = rows.length, last = N - 1;
    const adj = tr.map(x => x * close[last] / tr[last]);
    const chg = new Array(N).fill(null);
    for (let i = 10; i < N; i++) chg[i] = adj[i] / adj[i - 10] - 1;
    const w0 = dates[0] > W0 - 40 * DAY ? Math.max(W0, dates[10]) : W0;
    const win = []; for (let i = 0; i < N; i++) if (dates[i] >= w0 && chg[i] !== null) win.push(i);
    // 每月 10 日定期定額（遇休市順延）
    const dca = []; let [y, m] = parts(w0);
    if (ymd(y, m, 10) < w0) m++;
    if (m === 13) { y++; m = 1; }
    while (ymd(y, m, 10) <= dates[last]) {
      const tt = ymd(y, m, 10); dca.push(dates.findIndex(d => d >= tt)); m++;
      if (m === 13) { y++; m = 1; }
    }
    const val = (ix) => { const inv = AMT * ix.length; const v = psum(ix.map(i => AMT * adj[last] / adj[i])); return [inv, v - inv]; };
    const res = { A: [], B: [] };
    const [bi, bp] = val(dca);
    for (let th = 5; th <= 20; th++) {
      const trig = win.filter(i => chg[i] < -th / 100);
      const [ia, pa] = val(trig), [ib, pb] = val(dca.concat(trig));
      res.A.push({ th, days: trig.length, inv: ia, profit: pa, ret: ia ? pa / ia : null });
      res.B.push({ th, days: trig.length, inv: ib, profit: pb, ret: pb / ib });
    }
    const cur = chg[last], hist = win.map(i => chg[i]);
    const mu = mean(hist), sd = pstdev(hist), z = (cur - mu) / sd, pct = hist.filter(h => h < cur).length / hist.length;
    const score = z >= 0 ? 0 : pround(Math.min(Math.abs(z), 3) / 3 * 100);
    const label = z > -1 ? "常見" : z > -2 ? "少見" : z > -3 ? "稀少" : "極罕見";
    const c0 = dates[last] - 92 * DAY;
    const chart = []; for (let i = 0; i < N; i++) if (dates[i] >= c0 && chg[i] !== null) chart.push([isos[i], r2(chg[i] * 100)]);
    const h0 = Math.max(E0, dates[10]);
    const eps = []; let lt = -999;
    for (let i = 0; i < N; i++) {
      if (dates[i] < h0 || chg[i] === null) continue;
      if (chg[i] <= cur) { if (i - lt > 20) eps.push(i); lt = i; }
    }
    const fwd = {};
    for (const [wk, n] of [[4, 20], [12, 60], [24, 120]]) {
      const rr = eps.filter(i => i + n <= last).map(i => adj[i + n] / adj[i] - 1);
      fwd[wk] = { n: rr.length, mean: rr.length ? mean(rr) : null, median: rr.length ? median(rr) : null, win: rr.length ? rr.filter(r => r > 0).length / rr.length : null };
    }
    return {
      code: c, name: names[c] || c, kind: KIND[c] || "", latest: isos[last], close: close[last], cur, ref: isos[last - 10],
      mu, sd, z, pct, score, label, chart, res, base: { inv: bi, profit: bp, ret: bp / bi },
      win: isos[win[0]], days: win.length, dca: dca.length, eps: eps.map(i => [isos[i], r2(chg[i] * 100)]),
      fwd, e0: isos[dates.findIndex(d => d >= h0)], hist: hist.length, first: isos[0],
      events, ndiv: events.filter(e => e[0] === "div").length, short: dates[win[0]] > W0 + 5 * DAY,
    };
  }
}

// 跟 radar/build_radar.py 一樣的進位，產生塞進頁面的資料
export function forPage(d) {
  const r6 = (x) => Number(x.toFixed(6));
  const o = structuredClone(d);
  for (const c in o) {
    for (const k of ["mu", "sd", "z", "pct", "cur"]) o[c][k] = r6(o[c][k]);
    for (const s of "AB") for (const r of o[c].res[s]) { r.profit = Number(r.profit.toFixed(1)); r.ret = r.ret === null ? null : r6(r.ret); }
    for (const k in o[c].base) o[c].base[k] = r6(o[c].base[k]);
  }
  return o;
}
