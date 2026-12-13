import os,subprocess,json
base='/var/tmp/c1/054'
for arm in ['rust','pglite']:
 env={'PATH':os.environ['PATH'],'HOME':base+'/fresh/'+arm,'TMPDIR':'/var/tmp','TZ':'UTC','GBRAIN_RUST_ENGINE_ADDON':'/var/tmp/addons/c1-merge-dfa5.node','GBRAIN_SELF_UPGRADE_MODE':'off','GBRAIN_SKIP_STARTUP_HOOKS':'1','GBRAIN_SWEEP':'0','GBRAIN_NO_ONBOARD_NUDGE':'1','GBRAIN_INIT_SKIP_EMBED_CHECK':'1'}
 prefix=base+'/raw/'+arm+'-sync-inventory'
 with open(prefix+'.stdout','wb')as out,open(prefix+'.stderr','wb')as err:
  r=subprocess.run(['timeout','300','bun','--no-env-file',base+'/inventory-preserve-sync.ts',prefix],cwd=base+'/cwd',env=env,stdout=out,stderr=err)
 print(json.dumps({'arm':arm,'rc':r.returncode}),flush=True)
