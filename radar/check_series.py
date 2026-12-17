import sys
rows=[l.strip().split(',') for l in open(sys.argv[1]) if l.strip()]
ds=[r[0] for r in rows]
bad=[d for d in ds if ds.count(d)>1]
if bad: print('DUPLICATE',sorted(set(bad)))
if ds!=sorted(ds): print('NOT SORTED')
for i in range(1,len(rows)):
    d,c,ch=rows[i]; pc=float(rows[i-1][1])
    try: v=float(ch.replace('X',''))
    except: print('BADFIELD',d,ch); continue
    if ch.startswith('X') or abs(float(c)-pc-v)>0.006:
        print('BREAK',d,'prev',rows[i-1][1],'close',c,'chg',ch,'implied_ref',round(float(c)-v,3))
print('rows',len(rows),ds[0] if ds else None,ds[-1] if ds else None)
