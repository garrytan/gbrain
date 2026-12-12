import re,sys,glob
m={}
for l in open('/var/tmp/r19/sha-map.tsv'):
    a,b=l.split()[:2]; m[a[:10]]=b[:10]
heads={'A1':None,'A2':'## Item matrix','B':'## Item matrix','C':'## Item matrix','D1':'## Item matrix','D2':'**Item matrix**','E1':'## Item matrix','E2':'## Red/green proof','E3':'## Item matrix','G1':'## Item proof','G2':'## Item matrix','X1':'## Item matrix','X2':'**Red, green','X3':'## Item matrix','X4':'## Results per item'}
def tr(s):
    def f(mo):
        t=mo.group(0); k=t[:10]
        return m.get(k,t) if len(t)>=7 else t
    return re.sub(r'\b[0-9a-f]{7,40}\b',f,s)
out=[]
for k,h in heads.items():
    L=open(f'/var/tmp/r19/reports/r19-{k}.md').read().split('\n')
    if h is None:
        # A1: find first table after Output
        i=next(i for i,l in enumerate(L) if 'red' in l.lower() and '|' in l)
        i=max(0,i-2)
    else:
        i=next(i for i,l in enumerate(L) if l.startswith(h))
    j=i+1
    while j<len(L) and not (L[j].startswith('## ') or (L[j].startswith('**') and j>i+1 and h.startswith('**'))): j+=1
    out.append(f'\n### Worker {k}\n'+tr('\n'.join(L[i:j])))
open('/var/tmp/r19/cls/matrix-raw.md','w').write('\n'.join(out))
