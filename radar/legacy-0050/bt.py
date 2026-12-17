# 舊版：只做 0050 的第一版回測（已被 ../calc_radar.py 取代）。保留原樣，路徑是當時工作環境的 /home/user/...，要跑需自行改路徑。
import json, datetime as dt, statistics as st
D='/home/user/bt/'
rows=[l.strip().split(',') for l in open(D+'all.csv') if l.strip()]
def pd(s):
    y,m,d=map(int,s.split('/')); return dt.date(y+1911,m,d)
dates=[pd(r[0]) for r in rows]; close=[float(r[1]) for r in rows]
divs={pd(r[0]):(float(r[1]),float(r[2])) for r in (l.strip().split(',') for l in open(D+'divs.csv'))}
SPLIT=dt.date(2025,6,18)
# total-return index
tr=[1.0]
for i in range(1,len(rows)):
    prev=close[i-1]
    if dates[i]==SPLIT: prev=prev/4
    dv=0
    if dates[i] in divs:
        pc,dv=divs[dates[i]]; assert abs(pc-close[i-1])<1e-9,(dates[i],pc,close[i-1])
        if dates[i]>SPLIT: pass
    tr.append(tr[-1]*(close[i]+dv)/prev)
for d in divs: assert d in dates
adj=[t*close[-1]/tr[-1] for t in tr]
N=len(dates); last=N-1
chg10=[None]*N
for i in range(10,N): chg10[i]=adj[i]/adj[i-10]-1
# 2-year window
W0=dt.date(2024,12,10)
win=[i for i in range(N) if dates[i]>=W0]
# DCA dates: 10th of each month, next trading day if closed
dca=[]
y,m=2024,12
while True:
    t=dt.date(y,m,10)
    if t>dates[-1]: break
    j=next((i for i in range(N) if dates[i]>=t),None)
    if j is None: break
    dca.append(j); m+=1
    if m==13: y,m=y+1,1
AMT=5000
def val(idxs):
    inv=AMT*len(idxs); v=sum(AMT*adj[last]/adj[i] for i in idxs); return inv,v-inv
res={'A':[],'B':[]}
base_inv,base_p=val(dca)
for th in range(5,21):
    trig=[i for i in win if chg10[i] is not None and chg10[i] < -th/100]
    ia,pa=val(trig)
    ib,pb=val(dca+trig)
    res['A'].append(dict(th=th,days=len(trig),inv=ia,profit=pa,ret=pa/ia if ia else None))
    res['B'].append(dict(th=th,days=len(trig),inv=ib,profit=pb,ret=pb/ib))
cur=chg10[last]
# 2-year distribution
hist=[chg10[i] for i in win if chg10[i] is not None]
mu=st.mean(hist); sd=st.pstdev(hist)
z=(cur-mu)/sd
pct=sum(1 for h in hist if h<cur)/len(hist)
# 3-month chart
c0=dates[last]-dt.timedelta(days=92)
chart=[(dates[i].isoformat(),round(chg10[i]*100,2)) for i in range(N) if dates[i]>=c0]
# 8-year episodes at current depth
E0=dt.date(dates[last].year-8,dates[last].month,dates[last].day)
def episodes(level,gap=20):
    eps=[];lastt=-999
    for i in range(N):
        if dates[i]<E0 or chg10[i] is None: continue
        if chg10[i]<=level:
            if i-lastt>gap: eps.append(i)
            lastt=i
    return eps
eps=episodes(cur)
fwd={}
for w,n in ((4,20),(12,60),(24,120)):
    rr=[adj[i+n]/adj[i]-1 for i in eps if i+n<=last]
    fwd[w]=dict(n=len(rr),mean=st.mean(rr) if rr else None,median=st.median(rr) if rr else None,win=sum(r>0 for r in rr)/len(rr) if rr else None)
out=dict(latest=dates[last].isoformat(),latest_close=close[last],win_start=dates[win[0]].isoformat(),
 trading_days=len(win),dca_n=len(dca),dca_dates=[dates[i].isoformat() for i in dca],base=dict(inv=base_inv,profit=base_p,ret=base_p/base_inv),
 res=res,cur=cur,cur_ref=dates[last-10].isoformat(),mu=mu,sd=sd,z=z,pct=pct,chart=chart,
 eps=[(dates[i].isoformat(),round(chg10[i]*100,2)) for i in eps],fwd=fwd,e0=E0.isoformat(),hist_n=len(hist),
 data_start=dates[0].isoformat())
json.dump(out,open(D+'result.json','w'),ensure_ascii=False,indent=1)
print('latest',out['latest'],close[last],'cur',round(cur*100,2),'ref',out['cur_ref'],'win',out['win_start'],len(win),'dca',len(dca))
print('mu sd z pct',round(mu*100,2),round(sd*100,2),round(z,2),round(pct*100,1))
print('base',base_inv,round(base_p),round(base_p/base_inv*100,1))
for k in 'AB':
    for r in res[k]: print(k,r['th'],r['days'],r['inv'],round(r['profit']),None if r['ret'] is None else round(r['ret']*100,1))
print('eps',out['eps']); print(fwd)
# 12/15 check
i15=dates.index(dt.date(2026,12,15)); i14=i15-1
print('12/15 chg',round(chg10[i15]*100,2),'12/14',round(chg10[i14]*100,2),'z14',round((chg10[i14]-mu)/sd,2))
