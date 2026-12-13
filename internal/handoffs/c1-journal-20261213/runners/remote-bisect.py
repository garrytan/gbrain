import subprocess,pathlib,os,json
repo='/code/garrytan/gbrain';pins=['842fd26240','ba438652f2','e1a802b184','252ea5add3','5a3520754c','891a1b2cfa','956fd86ab9','874a9cbdc0','5abc36232b','81a177475f','61068e66e4'];out=[]
for pin in pins:
 root={'81a177475f':'/var/tmp/c1/registry-81a','61068e66e4':'/var/tmp/c1/registry-610'}.get(pin,'/var/tmp/c1/registry-'+pin)
 if not pathlib.Path(root).exists():
  subprocess.run(['git','worktree','add','--detach',root,pin],cwd=repo,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);os.symlink(repo+'/node_modules',root+'/node_modules')
 env=os.environ.copy();env.pop('DATABASE_URL',None);env.update(TMPDIR='/var/tmp',GBRAIN_TEST_ALLOW_DATABASE_URL='1',GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/c1j-048.node')
 with open('/var/tmp/c1/remote-'+pin+'.txt','w')as log:r=subprocess.run(['bun','test','test/rust-owner-ipc-remote-mark-tools.test.ts'],cwd=root,env=env,stdout=log,stderr=subprocess.STDOUT,timeout=90)
 out.append({'pin':pin,'rc':r.returncode});print(out[-1],flush=True)
pathlib.Path('/var/tmp/c1/remote-history.json').write_text(json.dumps(out))
