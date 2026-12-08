#!/usr/bin/env python3
"""uncalgroup.py <groups.tsv> [placement.json]: UNCALLED rows per merged PR (cap15k ruling). A member B:X declared in
merged PR g whose first referencing test lands in a later merged PR h is a row added by g and removed by h."""
import json, collections, sys
W='/var/tmp/trunk2/r5'
refs=json.load(open(f'{W}/rounds/regcheck/refs.json'))
G=[l.split('\t') for l in open(sys.argv[1]).read().splitlines()]
gof={c:r[0] for r in G for c in r[2].split()}; GO=[r[0] for r in G]; I={k:i for i,k in enumerate(GO)}
pl=json.load(open(sys.argv[2] if len(sys.argv)>2 else f'{W}/placement.json')); pr=pl['pr_of']
add=collections.Counter(); rem=collections.Counter(); cnt=collections.Counter(); nv=[]; rows=[]
for x,rs in refs.items():
    b='B:'+x
    if b not in pr: continue
    d=I[gof[pr[b]]]; ps=[I[gof[pr[r]]] for r in rs if r in pr]
    if not ps: nv.append((x,GO[d])); continue
    t=min(ps)
    if t<=d: continue
    add[GO[d]]+=1; rem[GO[t]]+=1; rows.append((x,GO[d],GO[t]))
    for k in range(d,t): cnt[GO[k]]+=1
print('rows',len(rows),'never-referenced',nv)
for k in GO:
    if add[k] or rem[k] or cnt[k]: print(f'{k}\t+{add[k]}\t-{rem[k]}\ttotal={cnt[k]}')
print('total after last merged PR',cnt[GO[-1]])
open(sys.argv[1].replace('groups.tsv','uncalled-rows.tsv'),'w').write(''.join(f'{x}\t{a}\t{b}\n' for x,a,b in sorted(rows,key=lambda r:(I[r[1]],r[0]))))
