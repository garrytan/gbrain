import subprocess, shutil, filecmp, hashlib, os, json
R='/code/garrytan/gbrain'; BASE='3ba168943e9c03e51008ba433551a0eab21c27cc'; EV='/var/tmp/j14/ev/s7/mut/'
T='test/engine-parity/c1-owner-activity.test.ts'; WS='test/engine-parity/c1-writer-status.test.ts'
OA='src/core/persistence/owner-activity.ts'
P=lambda p: R+'/'+p
SRC=[OA,WS]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
base=lambda p: subprocess.run(['git','-C',R,'show',f'{BASE}:{p}'],capture_output=True,text=True,check=True).stdout
def rep(f,a,c):
    assert src[f].count(a)==1,a; return {f:src[f].replace(a,c)}
M={
 'M1-call-site-reverted-to-raw': ({OA: base(OA)}, [T,WS]),
 'M2-requires-reverted-to-raw_sql': (rep(WS,"    requires: 'managed_persistence',\n    timeout: 60000,\n  }, async (engine, backend) => {\n    setEngineHostId(engine, HOST);","    requires: 'raw_sql',\n    timeout: 60000,\n  }, async (engine, backend) => {\n    setEngineHostId(engine, HOST);"), [WS]),
}
env=dict(os.environ, DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mut', GBRAIN_TEST_ALLOW_DATABASE_URL='1', GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.d938fc48.node', TMPDIR='/var/tmp')
h=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
res={'bun':subprocess.run(['bun','--version'],env=env,capture_output=True,text=True).stdout.strip(),'oracle_sha':{x:h(P(x)) for x in [T,WS]},'mutants':{}}
try:
  for name,(files,oracles) in M.items():
    for f,body in files.items(): open(P(f),'w').write(body)
    r={'files':sorted(files),'diff_lines':{f:sum(1 for l in subprocess.run(['diff',SAVE[f],P(f)],capture_output=True,text=True).stdout.splitlines() if l[:1] in '<>') for f in files},'oracles':{}}
    for T0 in oracles:
      out=EV+name+'.'+os.path.basename(T0)+'.out'
      with open(out,'w') as o:
        try: rc=subprocess.run(['bun','test',T0],cwd=R,env=env,stdout=o,stderr=subprocess.STDOUT,timeout=600).returncode
        except subprocess.TimeoutExpired: rc='timeout'
      txt=open(out).read()
      r['oracles'][T0]={'rc':rc,'verdict':'KILLED' if rc!=0 else 'SURVIVED','failed':[l[7:130] for l in txt.splitlines() if l.startswith('(fail)')][:8]}
    res['mutants'][name]=r
    for f in SRC: shutil.copy(SAVE[f],P(f)); assert filecmp.cmp(SAVE[f],P(f),shallow=False)
finally:
  for f in SRC: shutil.copy(SAVE[f],P(f))
res['restored']=all(filecmp.cmp(SAVE[f],P(f),shallow=False) for f in SRC)
print(json.dumps(res,indent=1))
