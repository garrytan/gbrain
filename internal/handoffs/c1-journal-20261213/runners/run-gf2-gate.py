import json,subprocess,os,pathlib,re
root=pathlib.Path('/var/tmp/c1/push-rebuild');out=pathlib.Path('/var/tmp/c1/guard-fix/gf2-full-gate');out.mkdir(exist_ok=True)
env=os.environ.copy();env.update(DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test',GBRAIN_TEST_ALLOW_DATABASE_URL='1',GBRAIN_TEST_BACKENDS='pglite,postgres',GBRAIN_TEST_RUST_ARM='1',GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/c1-link-status-final.node',TMPDIR='/var/tmp');results=[]
for file in json.load(open('/var/tmp/c1/carry-merge/gate-files.json')) + ['test/engine-parity/c1-valid-time-advisory.test.ts','test/engine-parity/c1-link-effect-states.test.ts','test/engine-parity/c1-links-rearm.test.ts','test/guard-fix-store-origin.test.ts','test/guard-fix-fact-sql-variants.test.ts']:
 log=out/(file.replace('/','_')+'.log')
 with log.open('w') as f:
  try:r=subprocess.run(['bun','test',file],cwd=root,env=env,stdout=f,stderr=subprocess.STDOUT,timeout=240);rc=r.returncode
  except subprocess.TimeoutExpired:rc='timeout'
 text=log.read_text();counts={k:int(re.findall(r'\b(\d+) '+k+r'\b',text)[-1]) if re.findall(r'\b(\d+) '+k+r'\b',text) else 0 for k in ['pass','fail','skip','todo']};results.append(dict(file=file,rc=rc,**counts));print(file,rc,counts,flush=True);(out/'results.json').write_text(json.dumps(results,indent=2))

log=out/'check-engine-sql-dynamic.log'
with log.open('w') as f:
 r=subprocess.run(['bun','run','check:engine-sql-dynamic'],cwd=root,env=env,stdout=f,stderr=subprocess.STDOUT)
print('check:engine-sql-dynamic',r.returncode,'required guard; must pass',flush=True)
