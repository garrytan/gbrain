import os,subprocess,json
from pathlib import Path
base='/var/tmp/c1/054';arm='rust'
env={'PATH':os.environ['PATH'],'HOME':base+'/fresh/'+arm,'TMPDIR':'/var/tmp','TZ':'UTC','GBRAIN_RUST_ENGINE_ADDON':'/var/tmp/addons/c1-merge-dfa5.node','GBRAIN_SELF_UPGRADE_MODE':'off','GBRAIN_SKIP_STARTUP_HOOKS':'1','GBRAIN_SWEEP':'0','GBRAIN_NO_ONBOARD_NUDGE':'1','GBRAIN_INIT_SKIP_EMBED_CHECK':'1'}
entries=list(map(json.loads,open(base+'/raw/rust-sync-inventory.entries.jsonl')))
for name in [x['name']for x in entries if x.get('error')]+['rls','rls_event_trigger']:
 r=subprocess.run(['bun','--no-env-file','run','/code/garrytan/gbrain/src/cli.ts','doctor','--only',name,'--budget-ms','0','--json'],cwd=base+'/cwd',env=env,capture_output=True,timeout=60)
 prefix=base+'/raw/rust-only-'+name
 Path(prefix+'.stdout').write_bytes(r.stdout);Path(prefix+'.stderr').write_bytes(r.stderr)
 try:
  x=json.loads(r.stdout);checks=[{'name':c['name'],'status':c['status'],'message':c.get('message')}for c in x['checks']]
 except Exception as e:checks=str(e)
 print(json.dumps({'name':name,'rc':r.returncode,'fallback':b'falling back' in r.stderr,'checks':checks}),flush=True)
