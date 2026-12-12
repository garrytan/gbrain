import re,sys
def hunks(path):
    L=open(path).read().split('\n'); out=[]; i=0; H=[]
    while i<len(L):
        if L[i].startswith('<<<<<<< '):
            j=L.index('=======',i); k=next(x for x in range(j,len(L)) if L[x].startswith('>>>>>>> '))
            H.append((len(out),L[i+1:j],L[j+1:k])); out.append(None); i=k+1; continue
        out.append(L[i]); i+=1
    return out,H
def write(path,fn):
    out,H=hunks(path); res=[]
    for n,(pos,o,t) in enumerate(H): res.append(fn(n,o,t))
    final=[]; it=iter(res)
    for l in out:
        if l is None: final.extend(next(it))
        else: final.append(l)
    open(path,'w').write('\n'.join(final)); print(path,len(H),'hunks')
concat=lambda n,o,t:o+t
write('src/core/engine-members/facts-repair-composition.ts', lambda n,o,t: o+t if n==0 else o[:-1]+[o[-1].replace(' {}',',')]+t)
write('src/core/engine-sql/part8-facades.ts', concat)
write('src/core/rust-engine/store-members/index.ts', concat)
write('src/core/engine-sql/chunk-reads.ts', lambda n,o,t:o+['}','']+t)
write('src/core/engine-sql/trust-withdrawals.ts', lambda n,o,t:o+['}','']+t)
def ma(n,o,t):
    assert len(o)==1 and 'findLiveTakeId' in o[0] and 'findTakeId' in t[0]; return o+t[1:]
write('src/core/rust-engine/member-access.ts', ma)
def cases(n,o,t):
    assert o[1].startswith('} as const') and t[1].startswith('} as const') and t[3].startswith('export const DOMAIN_OF')
    return [o[0],t[0]]+o[1:]+t[4:]
write('test/helpers/postgres-engine-sql-cases.ts', cases)
def r409(n,o,t):
    if n==0: return o+['];']+t
    spreads=lambda s: re.search(r'\[\.\.\.new Set\(\[(.*)\]\)\]',s)[1].split(', ')
    so,st=spreads(o[0]),spreads(t[0]); u=list(so)
    for x in st:
        if x not in u:
            u.insert(u.index('...PART8_87_ALLOWED'),x)
    return [re.sub(r'\[\.\.\.new Set\(\[(.*)\]\)\]','[...new Set(['+', '.join(u)+'])]',o[0])]
write('test/part5-rule409-surface-absence.test.ts', r409)
