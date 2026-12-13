import subprocess,pathlib,os,json
repo='/code/garrytan/gbrain';pins=['842fd26240','ba438652f2','e1a802b184','252ea5add3','5a3520754c','891a1b2cfa','956fd86ab9','874a9cbdc0','5abc36232b']
for pin in pins:
 root='/var/tmp/c1/registry-'+pin;
 if not pathlib.Path(root).exists():
  subprocess.run(['git','worktree','add','--detach',root,pin],cwd=repo,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);os.symlink(repo+'/node_modules',root+'/node_modules')
 env=os.environ.copy();env.update(REGISTRY_ROOT=root,REGISTRY_OUT='/var/tmp/c1/registry-history-'+pin)
 subprocess.run(['python3','/var/tmp/c1/run-registry-history.py'],env=env,stdout=open('/var/tmp/c1/registry-history-'+pin+'.txt','w'),stderr=subprocess.STDOUT,check=True)
 print('DONE',pin,flush=True)
