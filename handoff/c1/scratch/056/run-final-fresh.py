from pathlib import Path
import subprocess,json,os
root='/code/garrytan/gbrain';base='/var/tmp/c1/056/final-fresh'
for arm in ['rust','pglite']:
 env={'PATH':os.environ['PATH'],'HOME':base+'/'+arm,'TMPDIR':'/var/tmp','TZ':'UTC','GBRAIN_RUST_ENGINE_ADDON':'/var/tmp/addons/c1-merge-dfa5.node','GBRAIN_SELF_UPGRADE_MODE':'off','GBRAIN_SKIP_STARTUP_HOOKS':'1','GBRAIN_SWEEP':'0','GBRAIN_NO_ONBOARD_NUDGE':'1','GBRAIN_INIT_SKIP_EMBED_CHECK':'1'}
 for label,args in [('init',['init','--'+arm]+(['--db-only'] if arm=='pglite' else [])+['--no-embedding','--non-interactive','--json']),('doctor',['doctor','--json'])]:
  r=subprocess.run(['bun','--no-env-file','run',root+'/src/cli.ts']+args,env=env,cwd=base+'/cwd',capture_output=True,timeout=120)
  Path(base+'/raw/'+arm+'-'+label+'.stdout').write_bytes(r.stdout);Path(base+'/raw/'+arm+'-'+label+'.stderr').write_bytes(r.stderr)
  print(json.dumps({'arm':arm,'command':args,'rc':r.returncode,'stdout_bytes':len(r.stdout),'stderr_bytes':len(r.stderr)}),flush=True)
