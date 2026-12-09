#!/usr/bin/python3
import pathlib,subprocess,json,time,hashlib
root=pathlib.Path('/var/tmp/parts89-successor')
rows=[]
for n,names in [('5',['belief-purge-ledger','belief-purge-ledger-direct','transaction-settings']),('7',['owner-fact-reads','refusal-swallows-lane4','remote-access-matrix'])]:
 w=pathlib.Path('/code/garrytan/gbrain-owner-repro-'+n)
 receipt=root/('addon-owner-repro-'+n+'.json')
 deadline=time.monotonic()+3000
 while not receipt.exists():
  if time.monotonic()>deadline:raise RuntimeError('owner build receipt timed out '+n)
  time.sleep(5)
 subprocess.run(['python3','/code/.plans/parts89-addon-receipt.py',str(w)],stdout=subprocess.DEVNULL,check=True)
 for name in names:
  cmd=['flock','/var/tmp/parts89-db-tests.lock','python3','/code/.plans/parts89-run-isolated.py','--repo',str(w),'--label','owner-repro-'+n,'--postgres','--addon',str(w/'rust/target/addon/gbrain_engine.linux-x64-glibc.node'),'--','timeout','360','bun','--no-env-file','test','--timeout','120000','test/engine-parity/'+name+'.test.ts']
  for attempt in [1,2]:
   log=root/('owner-repro-'+n+'-'+name+'.attempt'+str(attempt)+'.log')
   with log.open('w') as f:r=subprocess.run(cmd,stdout=f,stderr=subprocess.STDOUT)
   rows.append(dict(owner=n,file='test/engine-parity/'+name+'.test.ts',attempt=attempt,exit=r.returncode,command=cmd,log=str(log),sha256=hashlib.sha256(log.read_bytes()).hexdigest()))
   (root/'owner-repro-results.json').write_text(json.dumps(rows,indent=2))
   print('OWNER',n,name,'attempt',attempt,'exit',r.returncode,flush=True)
   if r.returncode==0:break
