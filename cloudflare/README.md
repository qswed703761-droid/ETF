# ETF 工具：雲端版（Cloudflare Worker + D1）

跟「標案每日查詢」雲端版同樣的做法：**電腦關機也會每天收盤後**抓證交所資料、更新選股器和回檔加碼雷達、用 Telegram 推播。

## 做什麼

- 週一到週五台灣時間 15:00～18:55，每 5 分鐘觸發一次，每次做一小段：
  1. 抓證交所除權息結果（TWT49U）
  2. 抓上市個股日成交（OpenAPI STOCK_DAY_ALL）：更新選股器、14 檔雷達 ETF 的今日收盤
  3. 如果發現某檔少了幾天（今天的參考價跟資料庫最後一天接不上），抓那一檔的個股日成交（STOCK_DAY）補齊；分割也是這樣自動處理
  4. 算雷達（0050 單獨一次，其他一次 3 檔，因為免費方案每次 CPU 只有 10 毫秒）
  5. Telegram 推播：14 檔的稀有度分數、等級、10 日漲跌幅，加上選股器的漲跌家數和成交金額
- 證交所資料還沒更新就 5 分鐘後再試；到 18:50 還沒有今天的資料（假日、颱風假）就停止，不推播。
- 通常收盤資料出來後約半小時內會收到推播。
- 計算方式跟 `radar/calc_radar.py` 完全相同。`test/radar.test.mjs` 用 repo 裡的資料比對過，14 檔結果與 Python 版一致；第一次部署後的頁面也跟原本的頁面一模一樣。

## 網址（ADMIN_KEY 是部署時自己設的密碼）

- `https://etf-tools.<帳號>.workers.dev/?key=ADMIN_KEY`：狀態頁。第一次帶 key 開過之後，同一台手機或電腦會記住一年，之後不用再帶 key
- `/radar`：回檔加碼雷達　`/screener`：選股器
- `/run`：立即執行一段（按「繼續下一段」做下一段）；`/run?force=1` 今天重跑
- `/api/test-source`：檢查 Cloudflare 連不連得到證交所
- `/api/test-telegram`：送一則 Telegram 測試訊息

## 部署（第一次）

在 `cloudflare` 資料夾（需要 Node.js 和 Python）。Cloudflare 帳號和 Telegram 機器人可以跟標案系統共用。

```powershell
npm install
npx wrangler login                                   # 已經登入過（標案系統）就不用
npx wrangler d1 create etf-tools                     # 把印出的 database_id 填進 wrangler.toml
npx wrangler d1 execute etf-tools --remote --file=schema.sql
python scripts\migrate.py                            # 用 repo 裡現有的資料產生 data.sql
npx wrangler d1 execute etf-tools --remote --file=data.sql
npx wrangler secret put ADMIN_KEY                    # 自訂一組長密碼
npx wrangler secret put TG_TOKEN                     # 可以用標案系統 data\telegram.json 的 bot_token
npx wrangler secret put TG_CHAT_IDS                  # chat_ids，用逗號分隔
npx wrangler deploy
```

部署完：

1. 打開 `https://etf-tools.<帳號>.workers.dev/api/test-source?key=ADMIN_KEY`，確認兩個都是 HTTP 200。**這一步很重要**：證交所有時會擋國外或雲端主機，如果這裡失敗，雲端版就抓不到資料。
2. 打開 `/api/test-telegram?key=ADMIN_KEY`，確認 Telegram 收到測試訊息。
3. 把 Worker 網址填進 `wrangler.toml` 的 `SITE_URL`，再 `npx wrangler deploy` 一次，推播就會附上雷達頁連結。

## 日常操作

```powershell
npx wrangler tail                                    # 看雲端即時執行紀錄
npx wrangler secret put TG_CHAT_IDS                  # 加通知對象（整串重設）
npm test                                             # 用 repo 資料核對計算
```

- 想暫停推播：`wrangler.toml` 的 `TG_ENABLED` 改成 `"0"` 再 deploy。
- 想改推播時間：改 `wrangler.toml` 的 `crons`（UTC 時間，台灣 = UTC+8）。

## 費用

Workers 免費方案：每天 10 萬次請求、D1 每天 500 萬列讀取／10 萬列寫入，這個系統一天用不到 1%。若 Cloudflare 後台出現「Exceeded CPU」，可以把 `CALC_BATCH` 改成 `"2"`；或升級 Workers Paid（每月 5 美元），程式不用改。
