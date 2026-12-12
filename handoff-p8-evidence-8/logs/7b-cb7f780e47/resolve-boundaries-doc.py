import re,sys,csv
E='/var/tmp/p8/edges'
def edges(n):
    d={}
    for i,l in enumerate(open(f'{E}/{n}.tsv')):
        if i==0: continue
        r=l.rstrip('\n').split('\t'); d[(r[1],r[3])]=r
    return d
M=edges('merged')
def fmt_items(items):
    it=[x.strip() for x in items.split(',') if x.strip()]
    s=', '.join(f'`{x}`' for x in it[:4])
    return s+(f', +{len(it)-4}' if len(it)>4 else '')
def kind_rows(text):
    return {l.split('|')[1].strip():[int(c.strip().replace(',','')) for c in l.split('|')[2:4]] for l in text.split('Appendix A lists every pair')[0].split('\n') if re.match(r'^\| (Allowed direction|Against the order)',l)}
base=kind_rows(open(f'{E}/base/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md').read())
ours=kind_rows(open(f'{E}/ours/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md').read())
theirs=kind_rows(open(f'{E}/theirs/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md').read())
p='docs/designs/RUST_STORE_CRATE_BOUNDARIES.md'
lines=open(p).read().split('\n'); out=[]; i=0
row=re.compile(r'^\| `([^`]+)` \| `([^`]+)` \| (\d+)( \(test\))? \| ([^|]*) \|(.*)$')
while i<len(lines):
    l=lines[i]
    if l.startswith('<<<<<<< '):
        j=lines.index('=======',i); k=next(x for x in range(j,len(lines)) if lines[x].startswith('>>>>>>> '))
        for h in lines[i+1:j]:
            m=row.match(h)
            if m:
                e=M[(m[1],m[2])]
                h=f'| `{m[1]}` | `{m[2]}` | {e[4]}{" (test)" if e[5]=="yes" else ""} | {fmt_items(e[6])} |{m[6]}'
            elif re.match(r'^\| (Allowed direction|Against the order)',h):
                c=h.split('|'); key=c[1].strip(); v=[ours[key][x]+theirs[key][x]-base[key][x] for x in (0,1)]
                c[2]=f' {v[0]:,} '; c[3]=f' {v[1]:,} '; h='|'.join(c)
            elif 'resolved import sites' in h:
                tot=sum(int(r[4]) for r in M.values())
                h=re.sub(r'\*\*[\d,]+ resolved import sites\*\*',f'**{tot:,} resolved import sites**',h)
            out.append(h)
        i=k+1; continue
    out.append(l); i+=1
open(p,'w').write('\n'.join(out))
# validate every appendix row
app=open(p).read().split('## Appendix A:')[1]; bad=0
for m in re.finditer(r'^\| `([^`]+)` \| `([^`]+)` \| (\d+)',app,re.M):
    e=M.get((m[1],m[2]))
    if e is None or int(e[4])!=int(m[3]): bad+=1; print('MISMATCH',m[1],m[2],m[3],e and e[4])
print('mismatches',bad)
