import json,sys
ls=[json.loads(l[6:]) for l in open(sys.argv[1]) if l.startswith('PROBE ')]
print('arms',len(ls))
for k in ls[0]:
    vs=[json.dumps(x.get(k))[:130] for x in ls]
    print(k, '| SAME' if len(set(vs))==1 else '| DIFF')
    if len(set(vs))>1:
        for i,v in enumerate(vs): print('   ',['pglite','pg','rust'][i],v)
