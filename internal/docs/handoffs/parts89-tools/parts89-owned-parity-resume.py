#!/usr/bin/python3
import pathlib,json,subprocess,time
base=pathlib.Path('/var/tmp/parts89-successor');manifest=json.load(open('/code/.plans/parts89-canonical-ownership.json'));resultfile=base/'owned-parity-results.json';results=json.loads(resultfile.read_text());done={(r['cut'],r['file']) for r in results}
for n in ['84','85','86','87','91','92','93','94','83']:
 w=pathlib.Path('/code/garrytan/gbrain-parts89-'+n);receipt=base/('addon-'+n+'.json');deadline=time.monotonic()+7100
 while True:
  digest=subprocess.check_output(['python3','/code/.plans/parts89-addon-receipt.py',str(w),'--digest-only'],text=True).strip()
  if receipt.exists() and json.loads(receipt.read_text())['sourceDigest']==digest:break
  if time.monotonic()>deadline:raise RuntimeError('missing source-matched addon '+n)
  time.sleep(5)
 subprocess.run(['python3','/code/.plans/parts89-addon-receipt.py',str(w)],stdout=subprocess.DEVNULL,check=True)
 owner=n[0]+'.'+n[1];tests=sorted(p for p,o in manifest['files'].items() if o==owner and p.startswith('test/engine-parity/') and p.endswith('.test.ts') and (w/p).exists())
 for p in tests:
  if (n,p) in done:continue
  # Missing registration is a real failure. Do not bypass tally checks in this sweep.
  log=base/('parity-'+n+'-'+pathlib.Path(p).name+'.log')
  cmd=['python3','/code/.plans/parts89-run-isolated.py','--repo',str(w),'--label','parity'+n,'--postgres','--addon',str(w/'rust/target/addon/gbrain_engine.linux-x64-glibc.node'),'--','timeout','360','bun','--no-env-file','test','--timeout','120000',p]
  with log.open('w') as f:r=subprocess.run(['flock','/var/tmp/parts89-db-tests.lock',*cmd],stdout=f,stderr=subprocess.STDOUT)
  results.append({'cut':n,'file':p,'exit':r.returncode,'log':str(log)});resultfile.write_text(json.dumps(results,indent=2));print(n,pathlib.Path(p).name,r.returncode,flush=True)
