#!/usr/bin/python3
import pathlib,subprocess
base=pathlib.Path('/var/tmp/parts89-successor')
for n in ['81','83','84','85','86','87','91','92','93','94']:
 w='/code/garrytan/gbrain-parts89-'+n
 with (base/('tsc-'+n+'.log')).open('w') as f:
  r=subprocess.run(['python3','/code/.plans/parts89-run-isolated.py','--repo',w,'--label','tsc'+n,'--','node','--max-old-space-size=12288',w+'/node_modules/typescript/bin/tsc','--noEmit','--incremental','--tsBuildInfoFile','/var/tmp/parts89-'+n+'.tsbuildinfo'],stdout=f,stderr=subprocess.STDOUT)
 print(n,r.returncode,flush=True)
