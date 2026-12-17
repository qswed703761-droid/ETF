"""抓 ETF 回檔加碼雷達需要的證交所資料：每月日成交 (STOCK_DAY) 和除權息結果 (TWT49U)。

用法：
  python fetch_twse_history.py                       # 14 檔，0050 從 2018-11 起，其他從 2 年視窗前一個月起
  python fetch_twse_history.py --codes 0050 0056 --start 2024-11
  python fetch_twse_history.py --months 2            # 只補最近 2 個月（每天收盤後更新用）

輸出（跟 calc_radar.py 讀的格式一樣）：
  data/series/<代號>.csv        民國日期,收盤價,漲跌價差（除息日證交所標 X，例如 X0.00）
  data/dividends_twse.csv        資料日期,代號,除權息前收盤價,除權息參考價,權值+息值,權/息（0050 以外）
  data/0050_dividends_twse.csv   民國日期,除息前收盤價,息值（0050）

注意：這支程式是建 repo 時重新寫的。當初的資料是用 Claude 的網頁讀取工具一個月一個月抓下來，
沒有留下抓資料的程式。網址和欄位跟證交所網站相同，但這支程式本身還沒有對證交所實際跑過，
第一次用請先抓一兩檔核對。證交所會擋太密集的請求，所以每次請求之間會等幾秒。
分割（例如 0050 在 2025-06-18 一拆四）不用另外抓：calc_radar.py 會從「收盤價 − 漲跌價差 ≠ 前一天收盤」自動找出來。
"""
import argparse, datetime as dt, json, os, time, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
CODES = ['0050', '006208', '0052', '009816', '0056', '00878', '00919', '00929', '00918',
         '00713', '00981A', '00406A', '00631L', '00632R']
UA = {'User-Agent': 'tw-etf-tools', 'Accept': 'application/json'}
PAUSE = 3.5


def get(url, params):
    q = url + '?' + urllib.parse.urlencode(params)
    with urllib.request.urlopen(urllib.request.Request(q, headers=UA), timeout=60) as r:
        js = json.load(r)
    time.sleep(PAUSE)
    return js


def roc(d):
    return f'{d.year - 1911}/{d.month:02d}/{d.day:02d}'


def parse_roc(s):
    s = s.replace('年', '/').replace('月', '/').replace('日', '')
    y, m, d = map(int, s.split('/'))
    return dt.date(y + 1911, m, d)


def parse_stock_day(js):
    """STOCK_DAY 回傳 → [(民國日期, 收盤價, 漲跌價差)]。欄位：日期, 成交股數, 成交金額, 開盤價, 最高價, 最低價, 收盤價, 漲跌價差, ..."""
    if js.get('stat') != 'OK':
        return []
    f = js['fields']
    ci, xi = f.index('收盤價'), f.index('漲跌價差')
    out = []
    for r in js.get('data', []):
        close = r[ci].replace(',', '').strip()
        if close in ('', '--'):
            continue
        out.append((r[0].strip(), close, r[xi].replace(',', '').replace(' ', '')))
    return out


def parse_twt49u(js, codes):
    """TWT49U 回傳 → [(資料日期, 代號, 前收, 參考價, 權值+息值, 權/息)]。"""
    if js.get('stat') != 'OK':
        return []
    f = js['fields']
    idx = [f.index(k) for k in ('資料日期', '股票代號', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息')]
    out = []
    for r in js.get('data', []):
        row = [str(r[i]).replace(',', '').strip() for i in idx]
        if row[1] in codes:
            out.append(tuple(row))
    return out


def months(start, end):
    y, m = start
    while (y, m) <= end:
        yield y, m
        m += 1
        if m == 13:
            y, m = y + 1, 1


def fetch_series(code, start, end):
    path = os.path.join(DATA, 'series', code + '.csv')
    rows = {}
    if os.path.exists(path):
        for l in open(path, encoding='utf-8'):
            p = l.strip().split(',')
            if len(p) == 3:
                rows[p[0]] = p
    for y, m in months(start, end):
        js = get('https://www.twse.com.tw/exchangeReport/STOCK_DAY',
                 {'response': 'json', 'date': f'{y}{m:02d}01', 'stockNo': code})
        got = parse_stock_day(js)
        for r in got:
            rows[r[0]] = list(r)
        print(code, y, m, len(got))
    keys = sorted(rows, key=parse_roc)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, 'w', encoding='utf-8').write('\n'.join(','.join(rows[k]) for k in keys) + '\n')


def fetch_dividends(codes, start, end):
    """TWT49U 一次查一段期間；分年查，避免一次太長。"""
    got = []
    y = start.year
    while y <= end.year:
        a = max(start, dt.date(y, 1, 1)); b = min(end, dt.date(y, 12, 31))
        js = get('https://www.twse.com.tw/exchangeReport/TWT49U',
                 {'response': 'json', 'strDate': a.strftime('%Y%m%d'), 'endDate': b.strftime('%Y%m%d')})
        got += parse_twt49u(js, set(codes))
        y += 1
    # 0050 另存一份 (民國日期,前收,息值)；其餘跟舊檔合併
    other = os.path.join(DATA, 'dividends_twse.csv')
    keep = {}
    if os.path.exists(other):
        for l in open(other, encoding='utf-8'):
            p = l.strip().split(',')
            if len(p) == 6:
                keep[(p[0], p[1])] = p
    d50 = os.path.join(DATA, '0050_dividends_twse.csv')
    keep50 = {}
    if os.path.exists(d50):
        for l in open(d50, encoding='utf-8'):
            p = l.strip().split(',')
            if len(p) == 3:
                keep50[p[0]] = p
    for r in got:
        if '息' not in r[5]:
            continue  # 只處理配息；ETF 很少除權
        if r[1] == '0050':
            d = roc(parse_roc(r[0]))
            keep50[d] = [d, r[2], r[4]]
        else:
            keep[(r[0], r[1])] = list(r)
    open(other, 'w', encoding='utf-8').write(
        '\n'.join(','.join(v) for k, v in sorted(keep.items(), key=lambda kv: (kv[0][1], parse_roc(kv[0][0])))) + '\n')
    open(d50, 'w', encoding='utf-8').write(
        '\n'.join(','.join(keep50[k]) for k in sorted(keep50, key=parse_roc)) + '\n')
    print('dividends', len(got))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--codes', nargs='*', default=CODES)
    ap.add_argument('--start', help='YYYY-MM；不給的話 0050 從 2018-11，其他從 2 年視窗前一個月起')
    ap.add_argument('--months', type=int, help='只補最近幾個月')
    a = ap.parse_args()
    today = dt.date.today()
    end = (today.year, today.month)
    for c in a.codes:
        if a.months:
            y, m = today.year, today.month - (a.months - 1)
            while m < 1:
                y, m = y - 1, m + 12
            st = (y, m)
        elif a.start:
            st = tuple(map(int, a.start.split('-')))
        elif c == '0050':
            st = (2018, 11)
        else:
            w0 = dt.date(today.year - 2, today.month, 1) - dt.timedelta(days=1)
            st = (w0.year, w0.month)
        fetch_series(c, st, end)
    if a.months:
        first = dt.date(today.year, today.month, 1) - dt.timedelta(days=31 * a.months)
    elif a.start:
        y, m = map(int, a.start.split('-'))
        first = dt.date(y, m, 1)
    else:
        first = dt.date(2018, 11, 1)
    fetch_dividends(a.codes, first, today)


if __name__ == '__main__':
    main()
