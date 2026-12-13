#!/usr/bin/env python3
# Merge /var/tmp/r23/matrix/*.md into handoff matrix-r23.md; worker-branch hashes are mapped to vorflux/mu-r23 by subject.
import re,subprocess,sys
def sh(*a): return subprocess.run(a,capture_output=True,text=True,cwd='/code/garrytan/gbrain').stdout
BASE='e5049bd9a7'
by_subj={}
for l in sh('git','log','--format=%h %s',BASE+'..vorflux/mu-r23').splitlines():
    h,s=l.split(' ',1); by_subj.setdefault(s,h)
order=['priv','a4','ops','c3','tx','rusta','rustb','scan','e','f3','ruling2']
out=[open('/var/tmp/r23/matrix/_header.md').read().strip(),'']
miss=set()
for n in order:
    t=open(f'/var/tmp/r23/matrix/{n}.md').read()
    def rep(m):
        h=m.group(0)
        if h==BASE: return h
        s=sh('git','log','-1','--format=%s',h).strip()
        if not s: return h
        if s in by_subj: return by_subj[s]
        miss.add(h); return h+'*'
    t=re.sub(r'\b[0-9a-f]{10}\b',rep,t)
    out+=[f'## {n}','',t.strip(),'']
open(sys.argv[1],'w').write('\n'.join(out)+'\n')
print('unmapped',sorted(miss))
