// 用 repo 裡的資料跑一次 Worker 的計算，跟 Python 版算出來的 radar/data/multi.json 比對
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { compute, forPage, rocToIso } from "../src/radar.js";

const R = new URL("../../radar/data/", import.meta.url);
const series = {};
for (const f of readdirSync(new URL("series/", R))) {
  series[f.replace(".csv", "")] = readFileSync(new URL("series/" + f, R), "utf8").trim().split("\n").map(l => { const p = l.split(","); return [rocToIso(p[0]), parseFloat(p[1]), p[2]]; });
}
const divs = new Map();
for (const l of readFileSync(new URL("dividends_twse.csv", R), "utf8").trim().split("\n")) {
  const p = l.split(","); const [y, m, d] = p[0].match(/\d+/g).map(Number);
  divs.set(`${p[1]}|${rocToIso(`${y}/${m}/${d}`)}`, [parseFloat(p[2]), parseFloat(p[4])]);
}
for (const l of readFileSync(new URL("0050_dividends_twse.csv", R), "utf8").trim().split("\n")) {
  const p = l.split(","); divs.set(`0050|${rocToIso(p[0])}`, [parseFloat(p[1]), parseFloat(p[2])]);
}
const names = Object.fromEntries(JSON.parse(readFileSync(new URL("../../screener/data/etf.json", import.meta.url), "utf8")).map(r => [r[0], r[1]]));
const py = JSON.parse(readFileSync(new URL("multi.json", R), "utf8"));

test("Worker 計算結果與 Python 版相同（頁面用的進位後）", () => {
  const { out, problems } = compute(series, divs, names);
  assert.deepEqual(problems, []);
  const a = forPage(out), b = forPage(py);
  for (const c of Object.keys(b)) {
    const x = JSON.parse(JSON.stringify(a[c])), y = JSON.parse(JSON.stringify(b[c]));
    for (const k of Object.keys(y)) assert.deepEqual(x[k], y[k], `${c}.${k}`);
  }
  assert.deepEqual(Object.keys(a), Object.keys(b));
});

test("分批計算（一次幾檔）結果相同", () => {
  const all = compute(series, divs, names).out;
  const part = compute(series, divs, names, ["00919", "0052"], "2026-12-16").out;
  assert.deepEqual(part["00919"], all["00919"]);
  assert.deepEqual(part["0052"], all["0052"]);
});
