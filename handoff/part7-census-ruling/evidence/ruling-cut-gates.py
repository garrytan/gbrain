import subprocess,os,json
from pathlib import Path
os.chdir('/code/garrytan/gbrain-part7-withdrawals')
bs=['vorflux/part7-1-facts','vorflux/part7-2-facts','vorflux/part7-3-purge','vorflux/part7-4-repair','vorflux/part7-5-repair']
rows=[]
env=os.environ.copy();env.update({'TMPDIR':'/var/tmp','GBRAIN_VERIFY_MAX_PARALLEL':'1','GBRAIN_VERIFY_TIMEOUT':'900','GBRAIN_VERIFY_SKIP_TYPECHECK':'1'})
for n,b in enumerate(bs,71):
 subprocess.run(['git','switch',b],check=True)
 sha=subprocess.check_output(['git','rev-parse','--verify','HEAD'],text=True).strip()
 row={'cut':n,'branch':b,'head':sha}
 for label,cmd in [('typecheck',['bun','run','typecheck']),('verify',['bun','run','verify'])]:
  env['GBRAIN_VERIFY_LOG_DIR']=f'/var/tmp/p7-ruling-{n}-verify-details'
  path=f'/var/tmp/p7-ruling-{n}-{label}.log'
  with open(path,'w') as f:
   try:r=subprocess.run(cmd,env=env,stdout=f,stderr=subprocess.STDOUT,timeout=3600);rc=r.returncode
   except subprocess.TimeoutExpired:rc=124
  row[label]={'exit':rc,'log':path};print(n,sha,label,rc,flush=True)
 rows.append(row);Path('/code/.plans/part7-preserved-evidence/ruling-cut-gate-results.json').write_text(json.dumps(rows,indent=2))
