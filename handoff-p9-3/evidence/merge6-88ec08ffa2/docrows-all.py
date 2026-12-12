# --all variant: renders EVERY Appendix A row with fmt(), not only rows whose count changed.
# Same procedure as part 7b's e617216c01/cb7f780e47 doc refresh: rewrite Appendix A rows whose
# site count differs from the live --edges scan, then recompute the total and kind table.
import re,sys
P='docs/designs/RUST_STORE_CRATE_BOUNDARIES.md'
doc=open(P).read()
app=doc.split('## Appendix A:')[1]
rows={}
for m in re.finditer(r'^\| `([^`]+)` \| `([^`]+)` \| ([^|]+) \| (.*) \| ([^|]+) \|$',app,re.M):
    rows[(m[1],m[2])]=(m[3].strip(),m[4].strip(),m[5].strip(),m[0])
H={}
for l in open(sys.argv[1]).read().splitlines()[1:]:
    c=l.split('\t'); H[(c[1],c[3])]=c
def fmt(c):
    to=c[3]; items=sorted({i for i in c[6].split(', ') if i.startswith(to+'::')})
    s=', '.join('`%s`'%i for i in items[:4])+(', +%d'%(len(items)-4) if len(items)>4 else '')
    return c[4]+(' (test)' if c[5]=='yes' else ''),s
def kind(lands,c):
    if c[0]=='core': return 'Against the order, the importer is in `core`'
    if lands.startswith('dep') or lands.startswith('dev-dep'): return 'Allowed direction'
    if 'type moves' in lands: return 'Against the order, only types or constants imported'
    if 'helper moves' in lands: return 'Against the order, only pure Postgres-semantics helpers (and types) imported'
    if 'call moves up' in lands: return 'Against the order, other functions imported'
    if lands=='facade tests': return 'Against the order, tests only'
    raise Exception(lands)
assert set(rows)==set(H),(set(rows)^set(H))
t={};changed=[]
for k,(sites,items,lands,line) in rows.items():
    c=H[k]; kd=kind(lands,c); p,s=t.get(kd,(0,0)); t[kd]=(p+1,s+int(c[4]))
    s2,i2=fmt(c)
    new0="| `%s` | `%s` | %s | %s | %s |"%(k[0],k[1],s2,i2,lands)
    if new0!=line:
        new='| `%s` | `%s` | %s | %s | %s |'%(k[0],k[1],s2,i2,lands); assert doc.count(line)==1; doc=doc.replace(line,new); changed.append((k,sites,s2))
total=sum(v[1] for v in t.values())
doc,c1=re.subn(r'\*\*[\d,]+ resolved import sites\*\*','**%s resolved import sites**'%format(total,','),doc); assert c1==1
for kd,(p,s) in t.items():
    doc,c2=re.subn(r'^\| %s \| \d+ \| [\d,]+ \|'%re.escape(kd),'| %s | %d | %s |'%(kd,p,format(s,',')),doc,flags=re.M); assert c2==1,kd
open(P,'w').write(doc); print('rows',len(changed),'total',total); [print(x) for x in changed]; print(t)
