"""ETF 回檔加碼雷達：計算 10 日漲跌幅 Z 分數、稀有度分數、A/B 門檻回測。
讀 data/series/*.csv、data/dividends_twse.csv、data/0050_dividends_twse.csv、../screener/data/etf.json，
寫 data/multi.json。計算邏輯與當初產生頁面的程式相同，只把檔案路徑改成 repo 內的相對路徑，
並把「最新日期」「2 年視窗起點」改成由資料推算（2026-12-16 這份資料算出來跟原本寫死的值一樣）。
"""
import json, datetime as dt, statistics as st, re, os
HERE=os.path.dirname(os.path.abspath(__file__))
DATA=os.path.join(HERE,'data')
names={r[0]:r[1] for r in json.load(open(os.path.join(HERE,'..','screener','data','etf.json'),encoding='utf-8'))}
CODES=['0050','006208','0052','009816','0056','00878','00919','00929','00918','00713','00981A','00406A','00631L','00632R']
KIND={'0050':'市值型','006208':'市值型','0052':'市值型','009816':'市值型','0056':'高股息','00878':'高股息','00919':'高股息','00929':'高股息','00918':'高股息','00713':'高股息','00981A':'主動式','00406A':'主動式','00631L':'槓桿','00632R':'反向'}
def pd(s):
    y,m,d=map(int,s.split('/')); return dt.date(y+1911,m,d)
# dividends
DIV={}
for l in open(os.path.join(DATA,'dividends_twse.csv'),encoding='utf-8'):
    p=l.strip().split(',')
    y,m,d=map(int,re.findall(r'\d+',p[0])); DIV[(p[1],dt.date(y+1911,m,d))]=(float(p[2]),float(p[4]))
for l in open(os.path.join(DATA,'0050_dividends_twse.csv'),encoding='utf-8'):
    p=l.strip().split(','); DIV[('0050',pd(p[0]))]=(float(p[1]),float(p[2]))
def _last_date(c):
    ls=[l for l in open(os.path.join(DATA,'series',c+'.csv'),encoding='utf-8') if l.strip()]
    return pd(ls[-1].split(',')[0])
LATEST=_last_date('0050')                       # 原本寫死 2026-12-16
W0=dt.date(LATEST.year-2,LATEST.month,10)       # 2 年回測視窗起點，原本寫死 2024-12-10
CUT=(W0.replace(day=1)-dt.timedelta(days=1)).replace(day=1)  # 非 0050 只取視窗前一個月起的資料，原本寫死 2024-11-01
AMT=5000
def load(c):
    f=os.path.join(DATA,'series',c+'.csv')
    rows=[l.strip().split(',') for l in open(f,encoding='utf-8') if l.strip()]
    if c!='0050': rows=[r for r in rows if pd(r[0])>=CUT]
    return rows
out={}; notes=[]
for c in CODES:
    rows=load(c); dates=[pd(r[0]) for r in rows]; close=[float(r[1]) for r in rows]
    tr=[1.0]; events=[]
    for i in range(1,len(rows)):
        prev=close[i-1]; ch=rows[i][2]; dv=0
        if (c,dates[i]) in DIV:
            pcb,dv=DIV[(c,dates[i])]; assert abs(pcb-prev)<1e-6,(c,dates[i],pcb,prev)
            events.append(('div',dates[i].isoformat(),dv))
        elif ch.startswith('X'):
            raise SystemExit(f'unresolved X {c} {dates[i]}')
        else:
            ref=close[i]-float(ch)
            if abs(ref-prev)>0.006:
                k=prev/ref
                kk=round(k) if k>1 else 1/round(1/k)
                assert abs(k-kk)/kk<0.003,(c,dates[i],prev,ref,k)
                prev=prev/kk; events.append(('split',dates[i].isoformat(),kk))
        tr.append(tr[-1]*(close[i]+dv)/prev)
    for (cc,d) in DIV:
        if cc==c and d>=dates[0]: assert d in dates,(c,d)
    N=len(rows); last=N-1
    adj=[t*close[-1]/tr[-1] for t in tr]
    chg=[None]*N
    for i in range(10,N): chg[i]=adj[i]/adj[i-10]-1
    w0=max(W0,dates[10]) if dates[0]>W0-dt.timedelta(days=40) else W0
    win=[i for i in range(N) if dates[i]>=w0 and chg[i] is not None]
    dca=[]; y,m=w0.year,w0.month
    if dt.date(y,m,10)<w0: m+=1
    if m==13:y,m=y+1,1
    while dt.date(y,m,10)<=dates[-1]:
        t=dt.date(y,m,10); j=next(i for i in range(N) if dates[i]>=t); dca.append(j); m+=1
        if m==13:y,m=y+1,1
    def val(ix):
        inv=AMT*len(ix); v=sum(AMT*adj[last]/adj[i] for i in ix); return inv,v-inv
    res={'A':[],'B':[]}
    bi,bp=val(dca)
    for th in range(5,21):
        trig=[i for i in win if chg[i]< -th/100]
        ia,pa=val(trig); ib,pb=val(dca+trig)
        res['A'].append(dict(th=th,days=len(trig),inv=ia,profit=pa,ret=pa/ia if ia else None))
        res['B'].append(dict(th=th,days=len(trig),inv=ib,profit=pb,ret=pb/ib))
    cur=chg[last]; hist=[chg[i] for i in win]
    mu=st.mean(hist); sd=st.pstdev(hist); z=(cur-mu)/sd; pct=sum(h<cur for h in hist)/len(hist)
    score=0 if z>=0 else round(min(abs(z),3)/3*100)
    label='常見' if z>-1 else '少見' if z>-2 else '稀少' if z>-3 else '極罕見'
    c0=dates[last]-dt.timedelta(days=92)
    chart=[(dates[i].isoformat(),round(chg[i]*100,2)) for i in range(N) if dates[i]>=c0 and chg[i] is not None]
    E0=dt.date(LATEST.year-8,LATEST.month,LATEST.day)
    h0=max(E0,dates[10])
    eps=[];lt=-999
    for i in range(N):
        if dates[i]<h0 or chg[i] is None: continue
        if chg[i]<=cur:
            if i-lt>20: eps.append(i)
            lt=i
    fwd={}
    for wk,n in ((4,20),(12,60),(24,120)):
        rr=[adj[i+n]/adj[i]-1 for i in eps if i+n<=last]
        fwd[wk]=dict(n=len(rr),mean=st.mean(rr) if rr else None,median=st.median(rr) if rr else None,win=sum(r>0 for r in rr)/len(rr) if rr else None)
    out[c]=dict(code=c,name=names.get(c,c),kind=KIND[c],latest=dates[last].isoformat(),close=close[last],cur=cur,ref=dates[last-10].isoformat(),
      mu=mu,sd=sd,z=z,pct=pct,score=score,label=label,chart=chart,res=res,base=dict(inv=bi,profit=bp,ret=bp/bi),
      win=dates[win[0]].isoformat(),days=len(win),dca=len(dca),eps=[(dates[i].isoformat(),round(chg[i]*100,2)) for i in eps],
      fwd=fwd,e0=dates[[i for i in range(N) if dates[i]>=h0][0]].isoformat(),hist=len(hist),first=dates[0].isoformat(),
      events=events,ndiv=sum(1 for e in events if e[0]=='div'),short=dates[win[0]]>W0+dt.timedelta(days=5))
    o=out[c]
    print(f"{c:7}{o['name'][:8]:10}{o['latest']} close {o['close']:8} cur {cur*100:6.1f} z {z:5.2f} {label}{score:3} days {len(win)} dca {len(dca)} divs {o['ndiv']} splits {[e for e in events if e[0]=='split']} eps {len(eps)} win {o['win']}")
json.dump(out,open(os.path.join(DATA,'multi.json'),'w',encoding='utf-8'),ensure_ascii=False)
