// 推播用的雷達卡片圖：把 14 檔雷達結果畫成 PNG（Playwright + Chromium）。
// 失敗時回傳 null，推播會退回文字版，不影響上傳。
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const LV_STYLE = {
  "常見": { bg: "#e9e4da", fg: "#6b6358" },
  "少見": { bg: "#f6e7b8", fg: "#8a6a00" },
  "稀少": { bg: "#f7d2b5", fg: "#b1520d" },
  "極罕見": { bg: "#f2c0c0", fg: "#a31919" },
};
const pct = (x) => (x > 0 ? "+" : "") + (x * 100).toFixed(1) + "%";

export function cardHtml({ day, rows, hitCount }) {
  const [y, m, d] = day.split("-");
  const WEEK = "日一二三四五六";
  const w = WEEK[new Date(day + "T00:00:00Z").getUTCDay()];
  const list = rows.map(r => {
    const st = LV_STYLE[r.label] || LV_STYLE["常見"];
    const chg = r.cur ?? 0;
    const chgCls = chg < 0 ? "dn" : chg > 0 ? "up" : "";
    return `<div class="row">
      <div class="who"><div class="code">${esc(r.code)}</div><div class="name">${esc(r.name)}</div></div>
      <div class="lv"><span class="pill" style="background:${st.bg};color:${st.fg}">${esc(r.label)}</span><div class="score">分數 ${esc(r.score)}</div></div>
      <div class="chg"><div class="lbl">10日漲跌</div><div class="val ${chgCls}">${pct(chg)}</div></div>
      <div class="z"><div class="lbl">Z 值</div><div class="val">${(r.z >= 0 ? "+" : "") + Number(r.z).toFixed(2)}σ</div></div>
    </div>`;
  }).join("");
  const summary = hitCount ? `${hitCount} 檔跌到「稀少」以上` : "沒有 ETF 跌到「稀少」等級";
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}
  body{margin:0;background:#f4eee4;font-family:"Microsoft JhengHei","Noto Sans CJK TC","Noto Sans TC",system-ui,sans-serif;color:#222}
  .card{width:440px;padding:18px 18px 14px}
  .top{display:flex;justify-content:space-between;color:#7a5a2b;font-size:13px}
  h1{font-size:24px;margin:6px 0 2px;color:#1d2d44}
  .sub{font-size:14px;color:#555}
  .box{background:#fff;border-radius:14px;margin-top:12px;padding:6px 14px}
  .row{display:grid;grid-template-columns:128px 84px 90px 1fr;gap:8px;align-items:center;padding:9px 0;border-bottom:1px solid #eee}
  .row:last-child{border-bottom:none}
  .code{font-size:17px;font-weight:700;color:#1d2d44}
  .name{font-size:12px;color:#666;margin-top:2px}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}
  .score{font-size:12px;color:#666;margin-top:4px}
  .lbl{font-size:11px;color:#888}
  .val{font-size:16px;font-weight:700;color:#222;margin-top:2px}
  .dn{color:#1f7a3a}.up{color:#c0392b}
  .foot{font-size:11px;color:#8a7f70;margin-top:10px;line-height:1.5}
  .warn{color:#a31919;font-size:12px;margin-top:6px}
  </style></head><body><div class="card" id="card">
    <div class="top"><span>ETF 回檔加碼雷達</span><span>每日收盤・推播</span></div>
    <h1>${Number(m)}/${Number(d)}（${w}）收盤</h1>
    <div class="sub">${esc(summary)}</div>
    <div class="box">${list}</div>
    <div class="foot">分級依 10 日漲跌的 Z 值：≤−1σ 少見、≤−2σ 稀少、≤−3σ 極罕見。計算採還原股價。</div>
    <div class="warn">僅為歷史統計，不代表未來績效，非投資建議。</div>
  </div></body></html>`;
}

/** 回傳 PNG Buffer；Playwright 不存在或截圖失敗就回傳 null */
export async function renderCard({ day, rows }) {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return null; }
  const hitCount = rows.filter(r => ["稀少", "極罕見"].includes(r.label)).length;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 440, height: 600 }, deviceScaleFactor: 2 });
    await page.setContent(cardHtml({ day, rows, hitCount }), { waitUntil: "load" });
    return await (await page.$("#card")).screenshot({ type: "png" });
  } finally {
    await browser.close();
  }
}
