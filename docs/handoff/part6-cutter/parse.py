import re,json,sys
t=open(sys.argv[1]).read().split('\n')
prs={};cur=None;sec=None;inblock=False
for l in t:
    m=re.match(r'^### ([0-9]\.[0-9]+|PR-[A-Z0-9]+|11064|MF-[12]):',l)
    if m: cur=m.group(1); prs[cur]={'src':[],'test':[],'other':[],'hdr':[]}; sec=None; continue
    if l.startswith('## 7.'): cur=None
    if cur is None: continue
    if l.startswith('```'):
        inblock=not inblock; continue
    if not inblock:
        s=l.strip().rstrip(':').lower()
        if s=='source': sec='src'
        elif s.startswith('test'): sec='test'
        elif s=='other': sec='other'
        elif l.startswith('Depends') or l.startswith('Must-fix'): prs[cur]['hdr'].append(l)
        continue
    if sec: prs[cur][sec].append(l.split('\t'))
json.dump(prs,open(sys.argv[2],'w'),indent=0)
for k in prs:
    p=prs[k]; print(k,len(p['src']),len(p['test']),len(p['other']), sum(int(x[1]) for x in p['src'] if len(x)>1 and x[1].isdigit()))
allf=[f[0] for p in prs.values() for s in('src','test','other') for f in p[s]]
print('total files',len(allf),'unique',len(set(allf)))
