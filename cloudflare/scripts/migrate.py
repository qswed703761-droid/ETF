"""把 repo 裡現有的資料轉成 data.sql，第一次部署時匯入 D1（之後 Worker 每天自己更新）。

用法（在 cloudflare 資料夾）：
  python scripts/migrate.py
  npx wrangler d1 execute etf-tools --remote --file=data.sql
"""
import json, os, re

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
RADAR = os.path.join(ROOT, 'radar', 'data')
SCREENER = os.path.join(ROOT, 'screener', 'data')


def q(v):
    if v is None:
        return 'NULL'
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("'", "''") + "'"


def roc_iso(s):
    y, m, d = map(int, re.findall(r'\d+', s))
    return f'{y + 1911:04d}-{m:02d}-{d:02d}'


def inserts(table, cols, rows, size=200):
    out = []
    for i in range(0, len(rows), size):
        vals = ','.join('(' + ','.join(q(v) for v in r) + ')' for r in rows[i:i + size])
        out.append(f'INSERT OR REPLACE INTO {table} ({",".join(cols)}) VALUES {vals};')
    return out


sql = []
# 每日收盤
prices = []
for f in sorted(os.listdir(os.path.join(RADAR, 'series'))):
    code = f[:-4]
    for l in open(os.path.join(RADAR, 'series', f), encoding='utf-8'):
        p = l.strip().split(',')
        if len(p) == 3:
            prices.append((code, roc_iso(p[0]), float(p[1]), p[2]))
sql += inserts('prices', ['code', 'd', 'close', 'chg'], prices)
# 除息
divs = []
for l in open(os.path.join(RADAR, 'dividends_twse.csv'), encoding='utf-8'):
    p = l.strip().split(',')
    if len(p) == 6:
        divs.append((p[1], roc_iso(p[0]), float(p[2]), float(p[4]), p[5]))
for l in open(os.path.join(RADAR, '0050_dividends_twse.csv'), encoding='utf-8'):
    p = l.strip().split(',')
    if len(p) == 3:
        divs.append(('0050', roc_iso(p[0]), float(p[1]), float(p[2]), '息'))
sql += inserts('divs', ['code', 'd', 'preclose', 'value', 'kind'], divs)
# 選股器
day = open(os.path.join(SCREENER, 'date.txt')).read().strip()
etf = json.load(open(os.path.join(SCREENER, 'etf.json'), encoding='utf-8'))
sql += inserts('screener', ['day', 'data', 'at'], [(day, json.dumps(etf, ensure_ascii=False, separators=(',', ':')), day)])
# 雷達結果（跟 build_radar.py 一樣的進位）
d = json.load(open(os.path.join(RADAR, 'multi.json'), encoding='utf-8'))
radar = []
for c, o in d.items():
    for k in ('mu', 'sd', 'z', 'pct', 'cur'):
        o[k] = round(o[k], 6)
    for s in 'AB':
        for r in o['res'][s]:
            r['profit'] = round(r['profit'], 1)
            r['ret'] = None if r['ret'] is None else round(r['ret'], 6)
    o['base'] = {k: round(v, 6) for k, v in o['base'].items()}
    radar.append((c, json.dumps(o, ensure_ascii=False, separators=(',', ':')), o['latest'], o['name'], o['kind'],
                  o['score'], o['label'], o['z'], o['cur'], o['latest']))
sql += inserts('radar', ['code', 'data', 'latest', 'name', 'kind', 'score', 'label', 'z', 'cur', 'at'], radar, size=1)

out = os.path.join(os.path.dirname(HERE), 'data.sql')
open(out, 'w', encoding='utf-8').write('\n'.join(sql) + '\n')
print(f'data.sql：收盤 {len(prices)} 筆、除息 {len(divs)} 筆、選股器 {day}、雷達 {len(radar)} 檔')
