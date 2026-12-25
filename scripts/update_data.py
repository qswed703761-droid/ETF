#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
更新 data/etfs.json：台灣 ETF 篩選器資料快照。

資料來源（皆為公開端點，只用 Python 標準函式庫）：
  1. 上市行情：證交所 TWSE OpenAPI  /exchangeReport/STOCK_DAY_ALL
  2. 上櫃行情：櫃買 TPEx OpenAPI    /tpex_mainboard_daily_close_quotes
  3. 預估淨值：證交所 MIS all_etf.txt（盤後預估淨值與前日結算淨值）
  4. 基金規模：投信投顧公會 SITCA「ETF基本資料」月報（基金規模台幣）
  5. 總費用率、近一年配息：MoneyDJ ETF 排行頁（總費用率排行／配息欄位）
  6. 上市配息紀錄與組成：證交所 ETF e添富「配息清單列表」
     （除息日、配息金額、預估收益分配組成占比：股利所得／利息所得／
      收益平準金／已實現資本利得／其他所得）
  7. 次回除息預告：證交所 OpenAPI /exchangeReport/TWT48U_ALL（上市除權除息預告表）、
     櫃買 OpenAPI /tpex_exright_prepost（上櫃除權除息預告表）
  8. 上櫃配息紀錄：MoneyDJ ETF 基本資料頁配息紀錄表（逐檔抓取）

口徑與保護規則：
  - ETF 篩選：代號以 00 開頭（上市＋上櫃）。
  - 漲跌幅 = 漲跌 ÷（收盤 − 漲跌）× 100。
  - 殖利率 = 近 12 個月配息總額 ÷ 收盤價 × 100（MoneyDJ「近一年配息」欄位）。
  - 折溢價只在「預估淨值日期 == 該市場收盤日期」時計算，否則留 null，
    避免把跨日價差誤算成折溢價。
  - 配息次數：以最新收盤日為基準，往前 365 天內（不含基準日往前第 365 天）
    的除息次數。配息頻率由次數推估：≥10 次月配、3–9 次季配、2 次半年配、
    1 次年配、0 次近一年未配息（雙月配約 6 次，歸入季配區間，僅為推估）。
  - 下次除息：基準日之後最早的除息日；金額未公告時金額留 null（頁面顯示待公告），
    完全沒有預告時日期與金額皆 null（頁面顯示未預告）。
  - 配息組成：取最近一期有組成占比的配息（證交所公告之預估占比，僅上市有此欄位；
    上櫃無公開組成占比來源，留 null）。節稅占比 = 已實現資本利得占比 + 收益平準金占比。
  - 任一來源抓不到時，該欄位留 null 並在 metadata 註明，絕不捏造數字。

無法自動刷新的欄位（需人工確認）：
  - MoneyDJ 頁面版型若改版，費用／配息解析會失效，屆時欄位變 null，
    請檢查 parse_moneydj_* 的欄位對應。
  - SITCA 月報每月中才公布上個月資料，腳本會自動往前找最近一個有資料的月份。
  - 上櫃 ETF 的配息組成占比沒有公開的批次來源（證交所配息清單僅含上市），
    組成欄位對上櫃一律留 null；上櫃配息次數來自 MoneyDJ 逐檔配息紀錄，
    MoneyDJ 改版時該欄位會變 null。

執行：python3 scripts/update_data.py
輸出：data/etfs.json（相對專案根目錄）
"""

import html.parser
import json
import re
import ssl
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "etfs.json"
TAIPEI = timezone(timedelta(hours=8))
UA = {"User-Agent": "Mozilla/5.0 (etf-screener update_data.py)"}

TWSE_DAY_ALL = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL"
TPEX_DAILY = "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes"
TWSE_MIS_ETF = "https://mis.twse.com.tw/stock/data/all_etf.txt"
SITCA_ETF = "https://www.sitca.org.tw/ROC/SITCA_ETF/etf_statement2.aspx?txtYM={ym}&txtR1=0"
# MoneyDJ 排行頁每頁只回傳排序前段（約 100 檔），必須合併多組
# 排行欄位（eRank）、排序方向（eSort 1/2）與投資標的（eTarget）
# 篩選才能提高覆蓋率（實測合併後費用覆蓋由約 100 檔提升至 280 檔以上）。
MONEYDJ_EXPENSE = (
    "https://www.moneydj.com/ETF/X/Rank/Rank0005.xdjhtm"
    "?eCoin=0&eMid=TW&eOrd=t100160&eTab=6"
    "&eRank={rank}&eSort={sort}&eTarget={target}"
)
MONEYDJ_DIST = (
    "https://www.moneydj.com/ETF/X/Rank/Rank0014.xdjhtm"
    "?eOrd=t100160&eMid=TW&eCoin=0&eTab=0"
    "&eRank={rank}&eSort={sort}&eTarget={target}"
)
MONEYDJ_TARGETS = [0, 1, 7, 15, 16, 22, 24]
MONEYDJ_EXTRA_RANKS = ["mfe", "yeild", "price"]
TWSE_DIVIDEND_LIST = (
    "https://www.twse.com.tw/zh/ETFortune/dividendList"
    "?stkNo=&startDate={start}&endDate={end}"
)
TWSE_EXDIV_PREPOST = "https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL"
TPEX_EXDIV_PREPOST = "https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost"
MONEYDJ_BASIC_DIV = "https://www.moneydj.com/ETF/X/Basic/Basic0005.xdjhtm?etfid={code}.TW"


# Python 3.13 起預設加了 X.509 嚴格格式檢查，證交所／櫃買的憑證缺 Subject Key Identifier 會被拒絕。
# 只關掉這一項；憑證鏈與網域驗證照常（瀏覽器、Node 也是這樣驗）。
SSL_CTX = ssl.create_default_context()
SSL_CTX.verify_flags &= ~ssl.VERIFY_X509_STRICT


def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
        raw = resp.read()
    for enc in ("utf-8", "big5", "cp950"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def fetch_json(url):
    return json.loads(fetch(url))


def num(v):
    """把 '1,234.5'、'--'、'' 之類的值轉 float，失敗回 None。"""
    if v is None:
        return None
    s = str(v).replace(",", "").replace("%", "").strip()
    if s in ("", "--", "-", "N/A", "NA"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def roc_to_iso(d):
    """民國日期 1151218 / 115/12/18 -> 2026-12-18；西元日期原樣整理。"""
    s = re.sub(r"[^0-9]", "", str(d or ""))
    if len(s) == 7:  # 民國 yyyMMdd
        return f"{int(s[:3]) + 1911:04d}-{s[3:5]}-{s[5:7]}"
    if len(s) == 8:  # 西元 yyyyMMdd
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return None


def categorize(code, name):
    """依代號與名稱規則產生分類標籤（可多個）。規則寫在頁面說明中。"""
    tags = []
    n = name or ""
    if "主動" in n:
        tags.append("主動式")
    if any(k in n for k in ("高股息", "高息", "優息", "股息")):
        tags.append("高息")
    if "債" in n or code.endswith("B"):
        tags.append("債券")
    if any(k in n for k in ("S&P", "標普", "NASDAQ", "納斯達克", "美國", "美債", "道瓊", "費城", "那斯達克")):
        tags.append("美國")
    if any(k in n for k in ("正2", "正向", "槓桿")) or re.search(r"\dL$", code):
        tags.append("槓桿")
    if any(k in n for k in ("反1", "反向")) or re.search(r"\dR$", code):
        tags.append("反向")
    if not tags:
        tags.append("台股" if any(k in n for k in ("台灣", "臺灣", "台股", "富櫃", "櫃買")) else "海外")
    return tags


def base_row(market, code, name, date_iso, o, h, l, c, change, vol_shares, value):
    close = num(c)
    chg = num(change)
    prev = (close - chg) if (close is not None and chg is not None) else None
    chg_pct = (chg / prev * 100) if (prev not in (None, 0)) else None
    vol = num(vol_shares)
    val = num(value)
    return {
        "market": market,  # TWSE 上市 / TPEx 上櫃
        "code": code,
        "name": name,
        "categories": categorize(code, name),
        "date": date_iso,
        "open": num(o),
        "high": num(h),
        "low": num(l),
        "close": close,
        "change": chg,
        "changePct": round(chg_pct, 2) if chg_pct is not None else None,
        "volumeLots": round(vol / 1000) if vol is not None else None,
        "tradeValue100M": round(val / 1e8, 2) if val is not None else None,
        "nav": None,
        "navDate": None,
        "premiumPct": None,
        "fundSize100M": None,
        "dist12m": None,
        "yieldPct": None,
        "expensePct": None,
        "payoutCount12m": None,
        "payoutFreq": None,
        "nextExDivDate": None,
        "nextExDivAmount": None,
        "compExDivDate": None,
        "compDividendPct": None,
        "compInterestPct": None,
        "compEqualizationPct": None,
        "compCapitalGainPct": None,
        "compOtherPct": None,
        "compTaxSharePct": None,
    }


def load_twse():
    rows = fetch_json(TWSE_DAY_ALL)
    out, dates = [], set()
    for r in rows:
        code = str(r.get("Code", "")).strip()
        if not code.startswith("00"):
            continue
        d = roc_to_iso(r.get("Date"))
        dates.add(d)
        out.append(base_row(
            "TWSE", code, str(r.get("Name", "")).strip(), d,
            r.get("OpeningPrice"), r.get("HighestPrice"), r.get("LowestPrice"),
            r.get("ClosingPrice"), r.get("Change"), r.get("TradeVolume"),
            r.get("TradeValue"),
        ))
    return out, sorted(x for x in dates if x)


def load_tpex():
    rows = fetch_json(TPEX_DAILY)
    out, dates = [], set()
    for r in rows:
        code = str(r.get("SecuritiesCompanyCode") or r.get("Code") or "").strip()
        if not code.startswith("00"):
            continue
        d = roc_to_iso(r.get("Date"))
        dates.add(d)
        out.append(base_row(
            "TPEx", code,
            str(r.get("CompanyName") or r.get("Name") or "").strip(), d,
            r.get("Open"), r.get("High"), r.get("Low"),
            r.get("Close"), r.get("Change"),
            r.get("TradingShares") or r.get("TradeVolume"),
            r.get("TransactionAmount") or r.get("TradeValue"),
        ))
    return out, sorted(x for x in dates if x)


def load_nav():
    """TWSE MIS all_etf.txt：回傳 {code: (預估淨值, 日期)} 與資料日期。

    結構：{"a1": [{"msgArray": [...]}, ...]}，依發行公司分組。
    每筆欄位：a 代號、b 名稱、c 發行單位數、d 單位數變化、e 市價、
    f 預估淨值、g 折溢價(%)、h 前日結算淨值、i 日期(yyyyMMdd)、j 時間。
    （已用 0050 核對：e=90.00 市價、f=90.19 預估淨值、g=-0.21 折溢價。）
    """
    data = json.loads(fetch(TWSE_MIS_ETF))
    items = []
    for group in data.get("a1") or []:
        if isinstance(group, dict):
            items.extend(group.get("msgArray") or [])
    if not items:
        items = data.get("msgArray") or []
    nav = {}
    nav_date = None
    for it in items:
        code = str(it.get("a", "")).strip()
        est = num(it.get("f"))
        d = roc_to_iso(it.get("i"))
        if code.startswith("00") and est is not None:
            nav[code] = (est, d)
            nav_date = d or nav_date
    return nav, nav_date


class TableParser(html.parser.HTMLParser):
    """把 HTML 內所有 table 抽成 list[list[str]]。"""

    def __init__(self):
        super().__init__()
        self.tables, self._t, self._row, self._cell = [], None, None, None

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self._t = []
        elif tag == "tr" and self._t is not None:
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = []

    def handle_endtag(self, tag):
        if tag == "table" and self._t is not None:
            self.tables.append(self._t)
            self._t = None
        elif tag == "tr" and self._row is not None:
            if self._t is not None:
                self._t.append(self._row)
            self._row = None
        elif tag in ("td", "th") and self._cell is not None:
            if self._row is not None:
                self._row.append("".join(self._cell).strip())
            self._cell = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)


def extract_table(html_text, header_keywords):
    """找第一個表頭同時含指定關鍵字的 table，回傳 (表頭, 資料列)。"""
    p = TableParser()
    p.feed(html_text)
    for t in p.tables:
        for i, row in enumerate(t):
            joined = " ".join(row)
            if all(k in joined for k in header_keywords):
                return row, t[i + 1:]
    return None, []


def load_sitca():
    """SITCA ETF 基本資料月報：由本月往前找最近有資料的月份。"""
    now = datetime.now(TAIPEI)
    y, m = now.year, now.month
    for _ in range(4):
        ym = f"{y}{m:02d}"
        try:
            text = fetch(SITCA_ETF.format(ym=ym))
        except Exception:
            text = ""
        header, rows = extract_table(text, ["證券代號", "基金規模"])
        if header and rows:
            ci = next(i for i, h in enumerate(header) if "證券代號" in h)
            si = next(i for i, h in enumerate(header) if "基金規模(台幣)" in h or "基金規模（台幣）" in h)
            sizes = {}
            for r in rows:
                if len(r) <= max(ci, si):
                    continue
                code = r[ci].strip()
                v = num(r[si])
                if code.startswith("00") and v is not None:
                    sizes[code] = round(v / 1e8, 2)  # 元 -> 億元
            if sizes:
                return sizes, f"{y}-{m:02d}"
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    return {}, None


def load_moneydj(url_template, value_header):
    """MoneyDJ 排行頁：合併多組排序方向與標的篩選，依表頭找「代碼」與指定值欄位。

    每頁只回傳排序前段，單頁約 100 檔；合併 eSort=1/2 與多個 eTarget 後
    覆蓋率可達 250 檔以上。回傳 {code: value} 與日期字串。
    """
    out, date_str = {}, None
    combos = [("allex", s, t) for t in MONEYDJ_TARGETS for s in (2, 1)]
    combos += [(rk, s, 0) for rk in MONEYDJ_EXTRA_RANKS for s in (2, 1)]
    for rank, sort, target in combos:
            try:
                text = fetch(url_template.format(rank=rank, sort=sort, target=target))
            except Exception:
                continue
            header, rows = extract_table(text, ["代碼", value_header])
            if not header:
                continue
            ci = next(i for i, h in enumerate(header) if "代碼" in h)
            vi = next(i for i, h in enumerate(header) if value_header in h)
            di = next((i for i, h in enumerate(header) if h.strip() == "日期"), None)
            for r in rows:
                if len(r) <= max(ci, vi):
                    continue
                code = r[ci].strip()
                v = num(r[vi])
                if code.startswith("00") and v is not None and code not in out:
                    out[code] = v
                if di is not None and len(r) > di and r[di]:
                    date_str = r[di]
    return out, date_str


def tw_date_to_iso(s):
    """民國日期字串（如 115年12月16日）轉 ISO；失敗回 None。"""
    m = re.search(r"(\d{3})年(\d{1,2})月(\d{1,2})日", str(s or ""))
    if not m:
        return roc_to_iso(s)
    return f"{int(m.group(1)) + 1911:04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"


def parse_composition(block):
    """從證交所配息清單列的隱藏區塊解析預估收益分配組成占比。"""
    def pct(label):
        m = re.search(re.escape(label) + r"占比\s*([\d.]+)\s*%", block)
        return float(m.group(1)) if m else None

    comp = {
        "dividend": pct("股利所得"),
        "interest": pct("利息所得"),
        "equalization": pct("收益平準金"),
        "capitalGain": pct("已實現資本利得"),
        "other": pct("其他所得"),
    }
    return comp if any(v is not None for v in comp.values()) else None


def load_twse_dividends(anchor):
    """證交所 ETF e添富配息清單：回傳 {code: [{exDate, amount, comp}]}。

    頁面為伺服器渲染的完整表格（每列含隱藏的組成占比區塊），一次抓取
    涵蓋查詢區間內全部上市 ETF 配息。amount 為空字串代表金額尚未公告。
    """
    start = (anchor - timedelta(days=400)).strftime("%Y%m%d")
    end = (anchor + timedelta(days=150)).strftime("%Y%m%d")
    text = fetch(TWSE_DIVIDEND_LIST.format(start=start, end=end), timeout=120)
    out = {}
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", text, re.S):
        tds = re.findall(r"<td>(.*?)</td>", tr, re.S)
        if len(tds) < 6:
            continue
        code = re.sub(r"<[^>]+>", "", tds[0]).strip()
        if not code.startswith("00"):
            continue
        ex = tw_date_to_iso(re.sub(r"<[^>]+>", "", tds[2]))
        if not ex:
            continue
        amount = num(re.sub(r"<[^>]+>", "", tds[5]))
        out.setdefault(code, []).append({
            "exDate": ex,
            "amount": amount,
            "comp": parse_composition(tr),
        })
    return out


def load_exdiv_prepost():
    """除權除息預告表（上市＋上櫃）：回傳 {code: [(exDate, amount|None)]}。

    只收除息（上市 Exdividend 含「息」；上櫃 ExRrightsExDividend 含「除息」），
    CashDividend 為 0 或空白代表金額尚未公告，轉 None。
    """
    out = {}
    try:
        for r in fetch_json(TWSE_EXDIV_PREPOST):
            code = str(r.get("Code", "")).strip()
            if not code.startswith("00") or "息" not in str(r.get("Exdividend", "")):
                continue
            d = roc_to_iso(r.get("Date"))
            amt = num(r.get("CashDividend"))
            if d:
                out.setdefault(code, []).append((d, amt if amt else None))
    except Exception:
        pass
    try:
        for r in fetch_json(TPEX_EXDIV_PREPOST):
            code = str(r.get("SecuritiesCompanyCode", "")).strip()
            if not code.startswith("00") or "除息" not in str(r.get("ExRrightsExDividend", "")):
                continue
            d = roc_to_iso(r.get("ExRrightsExDividendDate"))
            amt = num(r.get("CashDividend"))
            if d:
                out.setdefault(code, []).append((d, amt if amt else None))
    except Exception:
        pass
    return out


def load_otc_payout_history(codes):
    """MoneyDJ 上櫃 ETF 配息紀錄（逐檔）：回傳 {code: [(exDate, amount)]}，抓不到的 code 不放入。"""

    def one(code):
        try:
            text = fetch(MONEYDJ_BASIC_DIV.format(code=code), timeout=30)
        except Exception:
            return code, None
        header, rows = extract_table(text, ["除息日", "配息總額"])
        if not header:
            return code, None
        di = next(i for i, h in enumerate(header) if "除息日" in h)
        ai = next(i for i, h in enumerate(header) if "配息總額" in h)
        hist = []
        for r in rows:
            if len(r) <= max(di, ai):
                continue
            d = roc_to_iso(r[di])
            if d:
                hist.append((d, num(r[ai])))
        return code, hist

    out = {}
    with ThreadPoolExecutor(max_workers=6) as ex:
        for code, hist in ex.map(one, codes):
            if hist is not None:
                out[code] = hist
    return out


def freq_label(count):
    """依近 12 個月配息次數推估頻率標籤。"""
    if count is None:
        return None
    if count >= 10:
        return "月配"
    if count >= 3:
        return "季配"
    if count == 2:
        return "半年配"
    if count == 1:
        return "年配"
    return "近一年未配息"


def main():
    notes = []
    listed, listed_dates = [], []
    otc, otc_dates = [], []
    try:
        listed, listed_dates = load_twse()
    except Exception as e:
        notes.append(f"TWSE 行情抓取失敗：{e}")
    try:
        otc, otc_dates = load_tpex()
    except Exception as e:
        notes.append(f"TPEx 行情抓取失敗：{e}")
    if not listed and not otc:
        print("上市與上櫃行情都抓不到，中止（不覆寫舊檔）。", file=sys.stderr)
        return 1

    etfs = {r["code"]: r for r in listed + otc}
    close_date = {}
    if listed_dates:
        close_date["TWSE"] = listed_dates[-1]
    if otc_dates:
        close_date["TPEx"] = otc_dates[-1]

    # 預估淨值
    nav, nav_date = {}, None
    try:
        nav, nav_date = load_nav()
    except Exception as e:
        notes.append(f"TWSE MIS 預估淨值抓取失敗：{e}")
    for code, (est, d) in nav.items():
        r = etfs.get(code)
        if r:
            r["nav"] = est
            r["navDate"] = d or nav_date

    # 基金規模（SITCA 月報）
    sizes, sitca_ym = {}, None
    try:
        sizes, sitca_ym = load_sitca()
    except Exception as e:
        notes.append(f"SITCA 基金規模抓取失敗：{e}")
    if not sizes:
        notes.append("SITCA 月報未取得基金規模（欄位留 null）")
    for code, v in sizes.items():
        if code in etfs:
            etfs[code]["fundSize100M"] = v

    # 總費用率與近一年配息（MoneyDJ）
    expense, expense_date = {}, None
    try:
        expense, expense_date = load_moneydj(MONEYDJ_EXPENSE, "總費用率")
    except Exception as e:
        notes.append(f"MoneyDJ 總費用率抓取失敗：{e}")
    if not expense:
        notes.append("MoneyDJ 總費用率未取得（欄位留 null）")
    dist, dist_date = {}, None
    try:
        dist, dist_date = load_moneydj(MONEYDJ_DIST, "近一年配息")
    except Exception as e:
        notes.append(f"MoneyDJ 近一年配息抓取失敗：{e}")
    if not dist:
        notes.append("MoneyDJ 近一年配息未取得（殖利率欄位留 null）")

    for code, r in etfs.items():
        if code in expense:
            r["expensePct"] = expense[code]
        if code in dist:
            r["dist12m"] = dist[code]
            if r["close"]:
                r["yieldPct"] = round(dist[code] / r["close"] * 100, 2)
        # 折溢價：淨值日期與該市場收盤日期同日才計算
        if r["nav"] and r["close"] and r["navDate"] and r["navDate"] == close_date.get(r["market"]):
            r["premiumPct"] = round((r["close"] - r["nav"]) / r["nav"] * 100, 2)

    # 配息次數／頻率、下次除息、配息組成
    anchor = max(close_date.values()) if close_date else datetime.now(TAIPEI).strftime("%Y-%m-%d")
    anchor_d = date.fromisoformat(anchor)
    win_start = (anchor_d - timedelta(days=365)).isoformat()

    twse_divs = {}
    try:
        twse_divs = load_twse_dividends(anchor_d)
    except Exception as e:
        notes.append(f"證交所配息清單抓取失敗：{e}")
    if not twse_divs:
        notes.append("證交所配息清單未取得（上市配息次數與組成留 null）")
    prepost = load_exdiv_prepost()
    if not prepost:
        notes.append("除權除息預告表未取得（下次除息僅用配息清單）")
    otc_codes = [c for c, r in etfs.items() if r["market"] == "TPEx"]
    otc_hist = {}
    try:
        otc_hist = load_otc_payout_history(otc_codes)
    except Exception as e:
        notes.append(f"MoneyDJ 上櫃配息紀錄抓取失敗：{e}")
    if len(otc_hist) < len(otc_codes):
        notes.append(f"MoneyDJ 上櫃配息紀錄僅取得 {len(otc_hist)}/{len(otc_codes)} 檔，其餘配息次數留 null")

    for code, r in etfs.items():
        # 配息次數（近 12 個月，含基準日當天除息）
        if r["market"] == "TWSE":
            if twse_divs:
                pays = twse_divs.get(code, [])
                r["payoutCount12m"] = sum(1 for p in pays if win_start < p["exDate"] <= anchor)
        else:
            hist = otc_hist.get(code)
            if hist is not None:
                r["payoutCount12m"] = sum(1 for d, _ in hist if win_start < d <= anchor)
        r["payoutFreq"] = freq_label(r["payoutCount12m"])

        # 下次除息：配息清單與預告表合併，取基準日之後最早者
        cands = {}
        for p in twse_divs.get(code, []):
            if p["exDate"] > anchor:
                cands[p["exDate"]] = p["amount"]
        for d, amt in prepost.get(code, []):
            if d > anchor and (d not in cands or cands[d] is None):
                cands[d] = amt
        if cands:
            nd = min(cands)
            r["nextExDivDate"] = nd
            r["nextExDivAmount"] = cands[nd]

        # 配息組成：最近一期有組成占比者（優先取基準日以前最近一期）
        with_comp = [p for p in twse_divs.get(code, []) if p["comp"]]
        if with_comp:
            past = [p for p in with_comp if p["exDate"] <= anchor]
            pick = max(past or with_comp, key=lambda p: p["exDate"])
            c = pick["comp"]
            r["compExDivDate"] = pick["exDate"]
            r["compDividendPct"] = c["dividend"]
            r["compInterestPct"] = c["interest"]
            r["compEqualizationPct"] = c["equalization"]
            r["compCapitalGainPct"] = c["capitalGain"]
            r["compOtherPct"] = c["other"]
            if c["capitalGain"] is not None and c["equalization"] is not None:
                r["compTaxSharePct"] = round(c["capitalGain"] + c["equalization"], 2)

    rows = sorted(etfs.values(), key=lambda r: (r["market"], r["code"]))
    total = len(rows)

    def cov(key):
        return sum(1 for r in rows if r.get(key) is not None)

    meta = {
        "generatedAt": datetime.now(TAIPEI).strftime("%Y-%m-%d %H:%M:%S %Z"),
        "counts": {
            "total": total,
            "listed": sum(1 for r in rows if r["market"] == "TWSE"),
            "otc": sum(1 for r in rows if r["market"] == "TPEx"),
        },
        "closeDates": close_date,
        "fields": {
            "quotes": {"source": "TWSE OpenAPI STOCK_DAY_ALL / TPEx OpenAPI tpex_mainboard_daily_close_quotes",
                       "date": close_date, "coverage": total},
            "nav": {"source": "TWSE MIS all_etf.txt 預估淨值", "date": nav_date, "coverage": cov("nav")},
            "premiumPct": {"source": "收盤與預估淨值同日才計算 (收盤-淨值)/淨值",
                           "date": nav_date, "coverage": cov("premiumPct")},
            "fundSize100M": {"source": "投信投顧公會 SITCA ETF基本資料月報 基金規模(台幣)",
                             "date": sitca_ym, "coverage": cov("fundSize100M")},
            "yieldPct": {"source": "MoneyDJ 近一年配息 ÷ 收盤價", "date": dist_date, "coverage": cov("yieldPct")},
            "expensePct": {"source": "MoneyDJ ETF 總費用率排行", "date": expense_date, "coverage": cov("expensePct")},
            "payoutFreq": {"source": "近 12 個月除息次數推估（上市：證交所 ETF e添富配息清單；上櫃：MoneyDJ 配息紀錄）",
                           "date": anchor, "coverage": cov("payoutCount12m")},
            "nextExDiv": {"source": "證交所配息清單＋上市/上櫃除權除息預告表（金額空白＝待公告）",
                          "date": anchor, "coverage": cov("nextExDivDate")},
            "composition": {"source": "證交所配息清單 預估收益分配組成占比（僅上市；上櫃無公開組成占比來源）",
                            "date": anchor, "coverage": cov("compTaxSharePct")},
        },
        "notes": notes,
        "disclaimer": "官方 OpenAPI 為最新公布快照，非盤中即時資料；本頁數字為市場事實，不構成投資建議。",
    }

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"meta": meta, "etfs": rows}, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"寫入 {OUT}：共 {total} 檔（上市 {meta['counts']['listed']}／上櫃 {meta['counts']['otc']}）")
    print(f"收盤日期：{close_date}；淨值日期：{nav_date}；SITCA 月份：{sitca_ym}")
    for k, f in meta["fields"].items():
        print(f"  {k}: 覆蓋 {f['coverage']}/{total}（來源日期 {f['date']}）")
    for n in notes:
        print(f"  注意：{n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
