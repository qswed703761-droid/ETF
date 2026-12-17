# 舊版：只做 0050 的第一版回測（已被 ../calc_radar.py 取代）。保留原樣，路徑是當時工作環境的 /home/user/...，要跑需自行改路徑。
import json
R=json.load(open('/home/user/bt/result.json'))
z=R['z']; score=0 if z>=0 else round(min(abs(z),3)/3*100)
label='常見' if z>-1 else '少見' if z>-2 else '稀少' if z>-3 else '極罕見'
data=dict(latest=R['latest'],close=R['latest_close'],cur=R['cur'],ref=R['cur_ref'],mu=R['mu'],sd=R['sd'],z=z,pct=R['pct'],
 score=score,label=label,chart=R['chart'],res=R['res'],base=R['base'],win=R['win_start'],days=R['trading_days'],dca=R['dca_n'],
 eps=R['eps'],fwd=R['fwd'],e0=R['e0'],hist=R['hist_n'])
html=open('/home/user/scripts/tpl.html').read().replace('__DATA__',json.dumps(data,ensure_ascii=False))
open('/home/user/page/index.html','w').write(html)
print(label,score)
