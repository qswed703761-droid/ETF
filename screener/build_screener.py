"""把 data/etf.json 和日期塞進 template.html，產生 index.html。
日期取 data/date.txt（fetch_stock_day_all.py 會寫），沒有的話用命令列參數，例如：
  python build_screener.py 2026-12-15
"""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
date = sys.argv[1] if len(sys.argv) > 1 else open(os.path.join(HERE, 'data', 'date.txt')).read().strip()
d = json.load(open(os.path.join(HERE, 'data', 'etf.json'), encoding='utf-8'))
t = open(os.path.join(HERE, 'template.html'), encoding='utf-8').read()
html = t.replace('__DATE__', date).replace('__DATA__', json.dumps(d, ensure_ascii=False, separators=(',', ':')))
open(os.path.join(HERE, 'index.html'), 'w', encoding='utf-8').write(html)
print('index.html', len(d), 'ETFs', date)
