-- ETF 工具（Cloudflare D1）資料表

-- 雷達 14 檔 ETF 的每日收盤（d = 西元日期 YYYY-MM-DD；chg = 證交所漲跌價差，除息日是 X0.00）
CREATE TABLE IF NOT EXISTS prices (code TEXT, d TEXT, close REAL, chg TEXT, PRIMARY KEY (code, d));

-- 除息紀錄（preclose = 除息前收盤價，value = 息值）
CREATE TABLE IF NOT EXISTS divs (code TEXT, d TEXT, preclose REAL, value REAL, kind TEXT, PRIMARY KEY (code, d));

-- 選股器：每天一列，data 跟 screener/data/etf.json 同格式
CREATE TABLE IF NOT EXISTS screener (day TEXT PRIMARY KEY, data TEXT, at TEXT);

-- 雷達計算結果：每檔一列，data 是頁面用的 JSON；其他欄位給推播和狀態頁用
CREATE TABLE IF NOT EXISTS radar (code TEXT PRIMARY KEY, data TEXT, latest TEXT, name TEXT, kind TEXT,
  score INTEGER, label TEXT, z REAL, cur REAL, at TEXT);

-- 每日執行紀錄：一天一列，stage 記到哪一段
CREATE TABLE IF NOT EXISTS runs (
  day TEXT PRIMARY KEY, stage TEXT, started_at TEXT, finished_at TEXT, notified_at TEXT,
  msg TEXT, errors TEXT, gaps TEXT, done_codes TEXT, tg_tries INTEGER DEFAULT 0
);
