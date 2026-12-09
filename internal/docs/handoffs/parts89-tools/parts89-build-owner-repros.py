#!/usr/bin/python3
import pathlib,subprocess,shutil,json
root=pathlib.Path('/var/tmp/parts89-successor')
for n in ['5','7']:
 w=pathlib.Path('/code/garrytan/gbrain-owner-repro-'+n)
 target=root/('cargo-'+w.name)
 target.mkdir(exist_ok=True)
 log=root/('build-owner-repro-'+n+'.log')
 with log.open('w') as f:
  subprocess.run(['cp','-a','--reflink=auto',str(root/'cargo-gbrain-parts89-82')+'/.',str(target)],stdout=f,stderr=subprocess.STDOUT,check=True)
  runner=['python3','/code/.plans/parts89-run-isolated.py','--repo',str(w),'--label','owner-build'+n,'--']
  subprocess.run(runner+['cargo','clean','--manifest-path','rust/Cargo.toml','--release','--target','x86_64-unknown-linux-gnu','-p','gbrain-store','-p','gbrain-napi'],stdout=f,stderr=subprocess.STDOUT,check=True)
  subprocess.run(runner+['cargo','build','--manifest-path','rust/Cargo.toml','--locked','--release','--target','x86_64-unknown-linux-gnu','-p','gbrain-napi','-j2'],stdout=f,stderr=subprocess.STDOUT,check=True)
  addon=w/'rust/target/addon/gbrain_engine.linux-x64-glibc.node'
  addon.parent.mkdir(parents=True,exist_ok=True)
  shutil.copyfile(target/'x86_64-unknown-linux-gnu/release/libgbrain_napi.so',addon)
  receipt=subprocess.check_output(['python3','/code/.plans/parts89-addon-receipt.py',str(w)],text=True)
  (root/('addon-owner-repro-'+n+'.json')).write_text(receipt)
 print('BUILT OWNER '+n,flush=True)
