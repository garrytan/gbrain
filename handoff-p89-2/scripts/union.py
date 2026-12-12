import sys,re
# resolve conflict blocks as theirs-then-ours (union). raw-sql baseline: merge rows by (path,kind) taking max count, keep sorted.
for path in sys.argv[1:]:
    lines=open(path).read().split('\n'); out=[]; i=0
    while i<len(lines):
        l=lines[i]
        if l.startswith('<<<<<<< '):
            ours=[];theirs=[];i+=1
            while not lines[i].startswith('======='): ours.append(lines[i]); i+=1
            i+=1
            while not lines[i].startswith('>>>>>>> '): theirs.append(lines[i]); i+=1
            if path.endswith('.tsv'):
                rows={}
                for r in theirs+ours:
                    f=r.split('\t'); k=(f[0],f[1])
                    if k not in rows or int(f[2])>int(rows[k].split('\t')[2]): rows[k]=r
                out.extend(sorted(rows.values()))
            else:
                out.extend(theirs+ours)
        else: out.append(l)
        i+=1
    open(path,'w').write('\n'.join(out))
