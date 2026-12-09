#!/usr/bin/python3
import concurrent.futures,pathlib,subprocess,shutil,sys
cuts=sys.argv[1:] or ['81','83','84','85','86','87','91','92','93','94']
base=pathlib.Path('/var/tmp/parts89-successor')
def build(n):
 w=pathlib.Path('/code/garrytan/gbrain-parts89-'+n); log=base/('build-'+n+'.log'); target=base/('cargo-'+w.name)
 digest=subprocess.check_output(['python3','/code/.plans/parts89-addon-receipt.py',str(w),'--digest-only'],text=True).strip()
 for existing in base.glob('addon-*.json'):
  import json
  data=json.loads(existing.read_text())
  if data['sourceDigest']==digest and pathlib.Path(data['addon']).exists():
   addon=w/'rust/target/addon/gbrain_engine.linux-x64-glibc.node';addon.parent.mkdir(parents=True,exist_ok=True)
   if pathlib.Path(data['addon'])!=addon:shutil.copyfile(data['addon'],addon)
   receipt=subprocess.check_output(['python3','/code/.plans/parts89-addon-receipt.py',str(w)],text=True)
   (base/('addon-'+n+'.json')).write_text(receipt)
   print('SOURCE-MATCHED '+n,flush=True);return
 target.mkdir(exist_ok=True)
 # Copy compiler cache, never hard-link it: each worktree owns its target.
 if not (target/'x86_64-unknown-linux-gnu').exists():
  subprocess.run(['cp','-a','/var/tmp/parts89-successor/cargo-gbrain-parts89-82/.',str(target)],check=True)
 runner=['python3','/code/.plans/parts89-run-isolated.py','--repo',str(w),'--label','build'+n,'--']
 with log.open('w') as f:
  subprocess.run(runner+['cargo','clean','--manifest-path','rust/Cargo.toml','--release','--target','x86_64-unknown-linux-gnu','-p','gbrain-store','-p','gbrain-napi'],stdout=f,stderr=subprocess.STDOUT,check=True)
  subprocess.run(runner+['cargo','build','--manifest-path','rust/Cargo.toml','--locked','--release','--target','x86_64-unknown-linux-gnu','-p','gbrain-napi','-j','2'],stdout=f,stderr=subprocess.STDOUT,check=True)
  addon=w/'rust/target/addon/gbrain_engine.linux-x64-glibc.node';addon.parent.mkdir(parents=True,exist_ok=True)
  shutil.copyfile(target/'x86_64-unknown-linux-gnu/release/libgbrain_napi.so',addon)
  receipt=subprocess.check_output(['python3','/code/.plans/parts89-addon-receipt.py',str(w)],text=True)
  (base/('addon-'+n+'.json')).write_text(receipt)
 print('BUILT '+n,flush=True)
with concurrent.futures.ThreadPoolExecutor(max_workers=1) as ex:
 for x in ex.map(build,cuts): pass
