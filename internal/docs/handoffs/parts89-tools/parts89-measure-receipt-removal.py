#!/usr/bin/python3
import subprocess,json
repo='/code/garrytan/gbrain-parts89-94'
base='c600f51f5ad6c6c6f0014548787c3c619c988be3'
def git(*args):return subprocess.check_output(['git','-C',repo,*args],text=True)
git('rev-parse','--verify',base)
rows=[]
for line in git('diff','--numstat',base,'--','src','rust').splitlines():
 a,d,path=line.split('\t')
 if '.generated.' in path:continue
 rows.append({'file':path,'added':int(a),'deleted':int(d)})
assert len(rows)==11,rows
assert git('hash-object','src/commands/doctor/checks/people-promotions.ts').strip()=='5426ac1fa8fd6ee6f1672eae61764c4c56eb363f'
expected={'src/core/people/purge.ts':'c3c09435d9960e9e7a9cfd7fe9617c9d2982db14','src/core/engine-sql/purge-slug-stores.ts':'7c5e15dad17201c29d6ed95ff7f0ada85d01f5db','src/core/rust-engine/store-members/purge-absent-stores.ts':'96e973758ebc43821ce66160480aaf7d9785dc7e'}
for path,blob in expected.items():assert git('hash-object',path).strip()==blob,path
print(json.dumps({'baseline':base,'sourceAdded':sum(x['added'] for x in rows),'sourceDeleted':sum(x['deleted'] for x in rows),'sourceFiles':len(rows),'doctorMatchesMaster':True,'lifecycleFilesUnchanged':True,'files':rows},indent=2))
