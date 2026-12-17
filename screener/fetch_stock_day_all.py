"""抓證交所 OpenAPI「上市個股日成交資訊」(STOCK_DAY_ALL)，只留代號 00 開頭的 ETF，存成 data/etf.json。

用法：
  python fetch_stock_day_all.py                 # 從證交所抓最新一個交易日
  python fetch_stock_day_all.py --from-file data/stock_day_all_20261215.txt   # 用已存的原始資料重做 etf.json

注意：這支程式是建 repo 時重新寫的。當初的資料是用 Claude 的網頁讀取工具抓下來再整理，
沒有留下抓資料的程式。轉換規則已經用 2026-12-15 的原始資料核對過，跟當時的 etf.json 一模一樣。
"""
import json, os, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
URL = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL'
FIELDS = ['Date', 'Code', 'Name', 'TradeVolume', 'TradeValue', 'OpeningPrice',
          'HighestPrice', 'LowestPrice', 'ClosingPrice', 'Change', 'Transaction']


def fetch():
    req = urllib.request.Request(URL, headers={'Accept': 'application/json', 'User-Agent': 'tw-etf-tools'})
    with urllib.request.urlopen(req, timeout=60) as r:
        rows = json.load(r)
    return [[str(row.get(k, '')).strip() for k in FIELDS] for row in rows]


def read_raw(path):
    return [l.rstrip('\n').split('|') for l in open(path, encoding='utf-8') if l.strip()]


def to_etf(rows):
    """[代號, 名稱, 成交股數, 成交金額, 收盤價, 漲跌, 成交筆數]；沒成交的收盤價是 null、量是 0。"""
    f = lambda s: float(s.replace(',', '')) if s not in ('', '--') else None
    i = lambda s: int(s.replace(',', '')) if s not in ('', '--') else 0
    out = []
    for r in rows:
        if not r[1].startswith('00'):
            continue
        out.append([r[1], r[2], i(r[3]), i(r[4]), f(r[8]), f(r[9]) or 0.0, i(r[10])])
    return out


def roc_to_iso(s):
    return f'{int(s[:-4]) + 1911}-{s[-4:-2]}-{s[-2:]}'


def main():
    if len(sys.argv) == 3 and sys.argv[1] == '--from-file':
        rows = read_raw(sys.argv[2])
    else:
        rows = [r for r in fetch() if r[1].startswith('00')]
        day = rows[0][0]
        raw = os.path.join(DATA, f'stock_day_all_{int(day[:-4]) + 1911}{day[-4:]}.txt')
        open(raw, 'w', encoding='utf-8').write('\n'.join('|'.join(r) for r in rows) + '\n')
        print('saved', raw)
    etf = to_etf(rows)
    json.dump(etf, open(os.path.join(DATA, 'etf.json'), 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    open(os.path.join(DATA, 'date.txt'), 'w').write(roc_to_iso(rows[0][0]) + '\n')
    print(len(etf), 'ETFs, date', roc_to_iso(rows[0][0]))


if __name__ == '__main__':
    main()
