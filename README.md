# ETF（台灣上市 ETF 工具）

台灣上市 ETF 的兩個小工具：**ETF 選股器** 和 **ETF 回檔加碼雷達**。
兩個頁面都是單一 HTML 檔，資料直接寫在頁面裡，用瀏覽器打開 `index.html` 就能看，不需要伺服器。

> ⚠️ `screener/index.html`、`radar/index.html` 是**收盤後的資料快照**（選股器：2026-12-15 收盤；雷達：2026-12-16 收盤），不會自動更新；要每天更新請部署下面的雲端版。
> 內容只是統計整理，**不是投資建議**。

## 1. ETF 選股器 `screener/`

列出證交所上市、代號 00 開頭的全部 ETF（2026-12-15 共 257 檔），可以依類型篩選、依漲跌幅、成交金額、成交量排序。

| 檔案 | 說明 |
|---|---|
| `index.html` | 頁面本身（跟當初發布的版本相同） |
| `template.html` | 頁面樣板，`__DATE__`、`__DATA__` 兩個位置會被換成資料 |
| `data/etf.json` | ETF 清單：`[代號, 名稱, 成交股數, 成交金額, 收盤價, 漲跌, 成交筆數]` |
| `data/stock_day_all_20261215.txt` | 證交所原始資料（以 `\|` 分隔） |
| `data/date.txt` | 資料日期 |
| `fetch_stock_day_all.py` | 抓證交所資料，產生 `etf.json` |
| `build_screener.py` | 產生 `index.html` |

淨值、折溢價欄位目前顯示「—」：證交所的即時淨值頁不允許程式抓取，所以沒有放。

## 2. ETF 回檔加碼雷達 `radar/`

看 14 檔常見 ETF 現在的「10 日漲跌幅」跟過去 2 年比起來有多少見，並回測「跌到某個門檻就加碼」的效果。

ETF：0050、006208、0052、009816（市值型）；0056、00878、00919、00929、00918、00713（高股息）；00981A、00406A（主動式）；00631L（槓桿）；00632R（反向）。

計算方式：

- **還原價**：把配息加回去、把分割調整回來，算出總報酬指數。分割是從證交所的「收盤價 − 漲跌價差 ≠ 前一天收盤」自動找出來（0050 2025/6/18 一拆四、0052 2025/11/26 一拆七、00631L 2026/3/31 一拆二十二、00632R 2024/12/11 七合一）。
- **10 日漲跌幅**：還原價今天 ÷ 10 個交易日前 − 1。
- **Z 分數**：(今天的 10 日漲跌幅 − 2 年平均) ÷ 2 年標準差。
- **稀有度分數**：Z ≥ 0 時為 0，否則 `min(|Z|, 3) ÷ 3 × 100`。標籤：Z > −1 常見、> −2 少見、> −3 稀少、其餘極罕見。
- **A/B 門檻回測**（2 年視窗，每次 5,000 元）：
  - A：只在 10 日跌幅超過門檻（−5% 到 −20%）那天買。
  - B：每月 10 日定期定額，加上 A 的加碼日。
  - 對照組：只有每月 10 日定期定額。
- **過去相同深度的回檔**：8 年內 10 日跌幅達到今天深度的次數（間隔 20 個交易日以上才算新的一次），以及之後 4、12、24 週的報酬。0050 有 8 年資料；其他 ETF 目前只放 2024/11 之後的資料，所以這一欄樣本很少。
- 009816、00981A、00406A 上市未滿 2 年，視窗從有資料的那天開始。

| 檔案 | 說明 |
|---|---|
| `index.html` | 頁面本身（跟當初發布的版本相同） |
| `template.html`、`radar.js.txt` | 頁面樣板和程式碼 |
| `data/series/<代號>.csv` | 每日收盤：`民國日期,收盤價,漲跌價差`（除息日證交所標 `X`） |
| `data/dividends_twse.csv` | 0050 以外的除息紀錄 |
| `data/0050_dividends_twse.csv` | 0050 除息紀錄 |
| `data/multi.json` | 計算結果 |
| `fetch_twse_history.py` | 抓證交所每月日成交和除權息資料 |
| `calc_radar.py` | 計算 Z 分數、稀有度、回測，產生 `data/multi.json` |
| `build_radar.py` | 產生 `index.html` |
| `check_series.py` | 檢查一個 series 檔有沒有重複日期、跳號或分割 |
| `legacy-0050/` | 第一版（只做 0050）的回測程式和頁面，已被上面取代，保留參考 |

## 3. 雲端版 `cloudflare/`（每天自動更新 + Telegram 推播）

Cloudflare Worker + D1，做法跟「標案每日查詢」雲端版一樣：週一到週五收盤後自動抓證交所資料、更新兩個頁面，並用 Telegram 推播 14 檔 ETF 的回檔稀有度。電腦關機也會跑。部署步驟見 [`cloudflare/README.md`](cloudflare/README.md)。

## 資料來源

全部來自臺灣證券交易所公開資料：

- 選股器：證交所 OpenAPI「上市個股日成交資訊」`https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL`
- 雷達：證交所「個股日成交資訊」`https://www.twse.com.tw/exchangeReport/STOCK_DAY`、「除權除息計算結果表」`https://www.twse.com.tw/exchangeReport/TWT49U`

目前沒有用到櫃買中心（TPEx）或期交所（TAIFEX）的資料，所以只涵蓋上市 ETF。

## 怎麼重跑

需要 Python 3（只用標準函式庫，不用另外安裝套件）。

```bash
# 選股器：抓最新一天 → 產生頁面
cd screener
python fetch_stock_day_all.py
python build_screener.py

# 雷達：補最近 2 個月資料 → 計算 → 產生頁面
cd ../radar
python fetch_twse_history.py --months 2
python calc_radar.py
python build_radar.py
```

證交所會擋太密集的請求，`fetch_twse_history.py` 每次請求間會等 3.5 秒；全部 14 檔從頭抓要幾百次請求，建議只補最近幾個月。
選股器要用雷達的 ETF 名稱，所以雷達的 `calc_radar.py` 會讀 `screener/data/etf.json`。

## 哪些是原本的程式，哪些是重寫的

當初的資料是在 Claude 的工作環境裡，用網頁讀取工具從證交所抓下來，**沒有留下抓資料的程式**。所以：

- **原本的程式（只改了檔案路徑）**：`calc_radar.py`（原 `multi.py`）、`build_radar.py`（原 `build.py`）、`check_series.py`（原 `breaks.py`）、`legacy-0050/` 裡的檔案（完全沒改，只加了一行說明）。`calc_radar.py` 另外把寫死的「最新日期 2026-12-16」「視窗起點 2024-12-10」改成由資料推算。用 repo 裡的資料重跑，`multi.json` 和 `index.html` 都跟原本的一模一樣。
- **建 repo 時新寫的**：`screener/fetch_stock_day_all.py`、`screener/build_screener.py`、`radar/fetch_twse_history.py`。
  - `build_screener.py` 和 `fetch_stock_day_all.py --from-file` 已經用 2026-12-15 的原始資料核對過，產生的 `etf.json`、`index.html` 跟原本的一模一樣。
  - 兩支抓資料的程式**還沒有對證交所實際連線跑過**（建 repo 的環境連不到證交所），只用模擬的回傳資料測過解析。第一次用請先抓一兩檔核對。
