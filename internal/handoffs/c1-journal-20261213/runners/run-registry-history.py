import glob,subprocess,os,json,pathlib
root=pathlib.Path(os.environ.get('REGISTRY_ROOT','/code/garrytan/gbrain'));names='rust-owner-ipc-confirming-reads rust-owner-ipc rust-owner-ipc-frames rust-owner-ipc-limits rust-owner-ipc-orphans rust-owner-ipc-peer rust-owner-ipc-remote rust-owner-ipc-remote-mark-tools rust-engine-member-access rust-engine-member-families-unique rust-engine-capability-classes rust-engine-shell rust-engine-status rust-engine-store engine-swap-cli part7-track2-member-registration part7-track2-write-classification n3-typed-read-guards typed-preparation-read-members typed-preparation-read-abort persistence-bounded-reads shadow-journal-bookkeeping-delegates shadow-follow-producer shadow-replay-read-members shadow-writer-eligibility'.split()
files=set('test/'+n+'.test.ts' for n in names)
files.update(open('/var/tmp/c1/registry-discovery.txt').read().splitlines());files.update(str(pathlib.Path(f).relative_to(root)) for f in glob.glob(str(root/'test/engine-parity/c1-*.test.ts')));files.update(['test/engine-parity/raw-sql.test.ts','test/e2e/shadow-journal-bookkeeping-delegates.test.ts']);files.update(str(pathlib.Path(f).relative_to(root)) for f in glob.glob(str(root/'test/rust-owner-ipc*.test.ts')))
files=sorted(set(files)|set(json.load(open('/var/tmp/c1/registry-files.json'))));pathlib.Path('/var/tmp/c1/registry-files.json').write_text(json.dumps(files));out=pathlib.Path(os.environ.get('REGISTRY_OUT','/var/tmp/c1/registry-current'));out.mkdir(exist_ok=True)
env=os.environ.copy();env.update(DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test',GBRAIN_TEST_ALLOW_DATABASE_URL='1',GBRAIN_TEST_BACKENDS='pglite,postgres',GBRAIN_TEST_RUST_ARM='1',GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/c1j-048.node',TMPDIR='/var/tmp');results=[]
for file in files:
 log=out/(file.replace('/','_')+'.log')
 if not (root/file).exists():results.append(dict(file=file,rc='missing'));continue
 with log.open('w') as f:
  try:r=subprocess.run(['bun','test',file],cwd=root,env=env,stdout=f,stderr=subprocess.STDOUT,timeout=150);rc=r.returncode
  except subprocess.TimeoutExpired:rc='timeout'
 text=log.read_text();tail='\n'.join(text.splitlines()[-7:]);results.append(dict(file=file,rc=rc,tail=tail));print(file,rc,flush=True);(out/'results.json').write_text(json.dumps(results,indent=2))
