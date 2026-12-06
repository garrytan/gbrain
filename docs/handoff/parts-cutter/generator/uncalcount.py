#!/usr/bin/env python3
"""uncalcount.py [placement.json]: UNCALLED rows per cut under ruling C(a). A member B:X declared at cut d whose first
referencing test node lands at cut t>d sits in UNCALLED on cuts d..t-1 (added by d, removed by t)."""
import json, collections, sys
W='/var/tmp/trunk2/r5'
refs=json.load(open(f'{W}/rounds/regcheck/refs.json'))
pl=json.load(open(sys.argv[1] if len(sys.argv)>1 else f'{W}/placement.json')); pr=pl['pr_of']; O=pl['prs']; I={k:i for i,k in enumerate(O)}
late=0; never=0; cnt=collections.Counter(); add=collections.Counter(); rem=collections.Counter(); nv=[]
for x,rs in refs.items():
    b='B:'+x
    if b not in pr: continue
    ps=[I[pr[r]] for r in rs if r in pr]
    if not ps: never+=1; nv.append(x); continue
    if min(ps)<=I[pr[b]]: continue
    late+=1; add[pr[b]]+=1; rem[O[min(ps)]]+=1
    for k in range(I[pr[b]],min(ps)): cnt[O[k]]+=1
print('late',late,'never',never,nv[:5],'cuts carrying rows',sum(1 for k in O if cnt[k]),'of',len(O),'total after last cut',cnt[O[-1]])
print(' '.join(f'{k}:+{add[k]}/-{rem[k]}={cnt[k]}' for k in O if cnt[k] or rem[k]))
