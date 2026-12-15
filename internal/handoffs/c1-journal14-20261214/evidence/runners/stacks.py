import json,sys
for l in open(sys.argv[1]):
    d=json.loads(l)
    if 'leg' in d: print('### leg',d['leg']); continue
    fr=[x.strip() for x in d['stack'].split('\n')[1:] if '/src/' in x]
    print(' member',d['member']); [print('   ',f.split('/wt-')[-1].split('/',1)[-1]) for f in fr[:8]]
