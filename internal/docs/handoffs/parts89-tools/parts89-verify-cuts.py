#!/usr/bin/python3
import pathlib,subprocess,json,time,sys
base=pathlib.Path('/var/tmp/parts89-successor')
for n in ['81','83','84','85','86','87','91','92','93','94']:
 w=pathlib.Path('/code/garrytan/gbrain-parts89-'+n);addon=w/'rust/target/addon/gbrain_engine.linux-x64-glibc.node'
 # Build job owns these files and publishes its verified receipt only after copy.
 receipt=base/('addon-'+n+'.json')
 deadline=time.monotonic()+7000
 while not receipt.exists():
  if time.monotonic()>deadline: raise RuntimeError('timed out waiting for addon '+n)
  time.sleep(5)
 subprocess.run(['python3','/code/.plans/parts89-addon-receipt.py',str(w)],stdout=subprocess.DEVNULL,check=True)
 common=['python3','/code/.plans/parts89-run-isolated.py','--repo',str(w),'--label','verify'+n,'--postgres','--addon',str(addon),'--']
 suites=['test/rust-engine-fact-entity-first-guards.test.ts','test/rust-engine-chronicle-master-guards.test.ts','test/init-rust-master-flags.test.ts']
 if n!='81':suites+=['test/init-rust.test.ts']
 if n in ['83','84','86','87','91','92','93','94']:suites+=['test/engine-parity/owned-content-failclosed.test.ts']
 if n in ['86','87','91','92','93','94']:suites+=['test/engine-parity/take-nudges.test.ts']
 with (base/('guards-'+n+'.log')).open('w') as f:
  r=subprocess.run(['flock','/var/tmp/parts89-db-tests.lock',*common,'bun','--no-env-file','test','--timeout','120000',*suites],stdout=f,stderr=subprocess.STDOUT)
 print('GUARDS',n,r.returncode,flush=True)
 if n in ['84','86','87','91','92','93','94']:
  for backend in ['pglite','postgres','rust']:
   with (base/('gitgap-'+n+'-'+backend+'.log')).open('w') as f:
    r=subprocess.run(common+['env','GITGAP_BACKEND='+backend,'bun','--no-env-file','test','--timeout','120000','test/git-gap-provider-three-engine.test.ts'],stdout=f,stderr=subprocess.STDOUT)
   print('GITGAP',n,backend,r.returncode,flush=True)
