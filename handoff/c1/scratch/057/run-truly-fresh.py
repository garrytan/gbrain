from pathlib import Path
import subprocess,json,os,tempfile
root='/code/garrytan/gbrain'
base=Path(tempfile.mkdtemp(prefix='final-fresh-',dir='/var/tmp/c1/057'))
(base/'cwd').mkdir();(base/'raw').mkdir()
results=[]
for arm in ['rust','pglite']:
 home=base/arm
 assert not home.exists()
 env={'PATH':os.environ['PATH'],'HOME':str(home),'TMPDIR':'/var/tmp','TZ':'UTC','GBRAIN_RUST_ENGINE_ADDON':'/var/tmp/addons/c1-merge-dfa5.node','GBRAIN_SELF_UPGRADE_MODE':'off','GBRAIN_SKIP_STARTUP_HOOKS':'1','GBRAIN_SWEEP':'0','GBRAIN_NO_ONBOARD_NUDGE':'1','GBRAIN_INIT_SKIP_EMBED_CHECK':'1'}
 for label,args in [('init',['init','--'+arm]+(['--db-only'] if arm=='pglite' else [])+['--no-embedding','--non-interactive','--json']),('doctor',['doctor','--json'])]:
  r=subprocess.run(['bun','--no-env-file','run',root+'/src/cli.ts']+args,env=env,cwd=str(base/'cwd'),capture_output=True,timeout=180)
  (base/'raw'/f'{arm}-{label}.stdout').write_bytes(r.stdout);(base/'raw'/f'{arm}-{label}.stderr').write_bytes(r.stderr)
  record={'arm':arm,'step':label,'rc':r.returncode,'stdout_bytes':len(r.stdout),'stderr_bytes':len(r.stderr)}
  if label=='doctor':
   data=json.loads(r.stdout);record.update(checks=len(data['checks']),warnings=sum(c['status']=='warn' for c in data['checks']),failures=[c['name']for c in data['checks']if c['status']=='fail'],complete=data.get('complete'),fallback=b'falling back to filesystem-only' in r.stderr)
  results.append(record)
(base/'summary.json').write_text(json.dumps(results,indent=2)+'\n')
Path('/var/tmp/c1/057/final-fresh-path.txt').write_text(str(base)+'\n')
print(json.dumps({'base':str(base),'head':subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip(),'results':results},indent=2))
