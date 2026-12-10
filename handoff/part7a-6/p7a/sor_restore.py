import re,subprocess,sys
def blk(text,m):
    s=text.split(f'<!-- {m}:start -->')[1].split(f'<!-- {m}:end -->')[0]
    return s
base=subprocess.run(['git','show','db519b4c18:docs/architecture/system-of-record.md'],capture_output=True,text=True).stdout
head=open('docs/architecture/system-of-record.md').read()
R=re.compile(r'^- `([^`]+)` \((\d+)\)(.*)$')
out=head
for m in ['write-attribution-covered','write-attribution-unattributed']:
    bl={}
    for line in blk(base,m).splitlines():
        r=R.match(line)
        if r: bl[r.group(1)]=(int(r.group(2)),r.group(3))
    hb=blk(head,m); new=[]
    for line in hb.splitlines():
        r=R.match(line)
        if not r: new.append(line); continue
        p,c,rest=r.group(1),int(r.group(2)),r.group(3)
        if rest.strip(): new.append(line); continue
        if p in bl:
            oc,orest=bl[p]
            if oc!=c: print(f'{m}: COUNT {p} {oc}->{c}',file=sys.stderr)
            new.append(f'- `{p}` ({c}){orest}')
        else:
            print(f'{m}: NEW {p} ({c})',file=sys.stderr); new.append(line)
    removed=[p for p in bl if not re.search(r'^- `'+re.escape(p)+'`',hb,re.M)]
    print(f'{m}: removed {len(removed)}: {removed}',file=sys.stderr)
    out=out.replace(hb,'\n'.join(new)+('\n' if hb.endswith('\n') else ''))
if '--write' in sys.argv: open('docs/architecture/system-of-record.md','w').write(out)
