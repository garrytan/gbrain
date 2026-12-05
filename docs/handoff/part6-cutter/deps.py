import json,re,sys
rows={}
for line in open(sys.argv[1]):
    if not line.startswith('| '): continue
    c=[x.strip() for x in line.strip().strip('|').split('|')]
    if len(c)<9 or c[0] in ('id','---'): continue
    if not re.fullmatch(r'(\d+\.\d+|PR-\w+|MF-\d|\d+|PS|C1-proof)',c[0]): continue
    if c[0] in rows: continue
    rows[c[0]]=[x.strip() for x in re.findall(r'(\d+\.\d+|PR-\w+|MF-\d)',c[3])]
json.dump(rows,open(sys.argv[2],'w'),indent=0)
print(len(rows),{k:rows[k] for k in ['6.1','6.6','6.8','7.6','9.4','8.1','9.2']})
