import collections,sys
rows=collections.OrderedDict()
for l in open(sys.argv[1],encoding='utf-8'):
    if l.startswith('DBG\t'):
        _,n,b,v=l.rstrip('\n').split('\t',3)
        rows.setdefault(n,{})[b]=v
for n,d in rows.items():
    if len(set(d.values()))>1:
        print('==',n)
        for b,v in d.items(): print('  ',b,v[:700])
print(len(rows),'cases')
