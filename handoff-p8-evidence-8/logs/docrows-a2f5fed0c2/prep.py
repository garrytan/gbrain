# Put 7b's side of each conflicted Appendix A row back, so docrows.py renders the row.
import re
D='/var/tmp/p8/docfix'; P='docs/designs/RUST_STORE_CRATE_BOUNDARIES.md'
conf=open(D+'/conf.md').read().split('\n')
row=re.compile(r'^\| `([^`]+)` \| `([^`]+)` \|')
theirs={}; i=0
while i<len(conf):
    if conf[i].startswith('<<<<<<< '):
        j=conf.index('=======',i); k=next(x for x in range(j,len(conf)) if conf[x].startswith('>>>>>>> '))
        for h in conf[j+1:k]:
            m=row.match(h)
            if m: theirs[(m[1],m[2])]=h
        i=k+1; continue
    i+=1
doc=open(P).read().split('\n'); n=0
head,app=None,None
idx=next(x for x,l in enumerate(doc) if l.startswith('## Appendix A:'))
for x in range(idx,len(doc)):
    m=row.match(doc[x])
    if m and (m[1],m[2]) in theirs:
        print('was:',doc[x][:200]); doc[x]=theirs[(m[1],m[2])]; n+=1
open(P,'w').write('\n'.join(doc)); print('restored',n,'of',len(theirs))
