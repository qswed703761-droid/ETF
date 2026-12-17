"""把 data/multi.json 塞進 template.html + radar.js.txt，產生 index.html（與當初的 build.py 相同，只改路徑）。"""
import json, os
HERE=os.path.dirname(os.path.abspath(__file__))
t=open(os.path.join(HERE,'template.html'),encoding='utf-8').read()
i=t.index('<script>\n{')
t=t[:i]+open(os.path.join(HERE,'radar.js.txt'),encoding='utf-8').read()
d=json.load(open(os.path.join(HERE,'data','multi.json'),encoding='utf-8'))
for c in d:
    for k in ('mu','sd','z','pct','cur'): d[c][k]=round(d[c][k],6)
    for s in 'AB':
        for r in d[c]['res'][s]:
            r['profit']=round(r['profit'],1); r['ret']=None if r['ret'] is None else round(r['ret'],6)
    d[c]['base']={k:round(v,6) for k,v in d[c]['base'].items()}
html=t.replace('__DATA__',json.dumps(d,ensure_ascii=False,separators=(',',':')))
open(os.path.join(HERE,'index.html'),'w',encoding='utf-8').write(html)
print('index.html', len(html))
