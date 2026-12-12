# Compare every Appendix A row with a fresh docrows fmt() render of the --edges scan.
import re,sys
doc=open('docs/designs/RUST_STORE_CRATE_BOUNDARIES.md').read(); app=doc.split('## Appendix A:')[1]
H={}
for l in open(sys.argv[1]).read().splitlines()[1:]:
    c=l.split('\t'); H[(c[1],c[3])]=c
def fmt(c):
    to=c[3]; items=sorted({i for i in c[6].split(', ') if i.startswith(to+'::')})
    return c[4]+(' (test)' if c[5]=='yes' else ''),', '.join('`%s`'%i for i in items[:4])+(', +%d'%(len(items)-4) if len(items)>4 else '')
n=bad=empty=0
for m in re.finditer(r'^\| `([^`]+)` \| `([^`]+)` \| ([^|]+) \| (.*) \| ([^|]+) \|$',app,re.M):
    n+=1; s,i=fmt(H[(m[1],m[2])]); empty+= (m[4].strip()=='')
    if (m[3].strip(),m[4].strip())!=(s,i): bad+=1; print('DIFF',m[1],m[2],'| doc:',m[3].strip(),m[4].strip()[:120],'| fmt:',s,i[:120])
print('rows',n,'differ',bad,'empty',empty)
