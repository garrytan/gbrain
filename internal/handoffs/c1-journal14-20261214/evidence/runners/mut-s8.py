import subprocess, shutil, filecmp, hashlib, os, json
R='/code/garrytan/gbrain'; EV='/var/tmp/j14/ev/s8/mut/'
os.makedirs(EV, exist_ok=True)
T='test/engine-parity/c1-owner-host-stale.test.ts'; OLD='test/doctor-owner-host-stale.test.ts'
OHS='src/commands/doctor/checks/owner-host-stale.ts'
P=lambda p: R+'/'+p
SRC=[OHS]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
CL="    if (!servesRawSql(engine) && !managesWorktrees(engine)) return { name: 'owner_host_stale', status: 'ok',"
def rep(f,a,c):
    assert src[f].count(a)==1,a; return {f:src[f].replace(a,c)}
M={
 'Ma-skip-removed': (rep(OHS, CL, "    if (false) return { name: 'owner_host_stale', status: 'ok',"), [T,OLD]),
 'Mb-and-to-or': (rep(OHS, CL, "    if (!servesRawSql(engine) || !managesWorktrees(engine)) return { name: 'owner_host_stale', status: 'ok',"), [T,OLD]),
 'Mc-servesRawSql-forced-true': (rep(OHS, CL, "    if (!true && !managesWorktrees(engine)) return { name: 'owner_host_stale', status: 'ok',"), [T,OLD]),
}
env=dict(os.environ, DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mut', GBRAIN_TEST_ALLOW_DATABASE_URL='1', GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.d938fc48.node', TMPDIR='/var/tmp')
h=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
res={'bun':subprocess.run(['bun','--version'],env=env,capture_output=True,text=True).stdout.strip(),'head':subprocess.run(['git','-C',R,'rev-parse','HEAD'],capture_output=True,text=True).stdout.strip(),'oracle_sha':{x:h(P(x)) for x in [T,OLD]},'mutants':{}}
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
      r['oracles'][T0]={'rc':rc,'verdict':'KILLED' if rc!=0 else 'SURVIVED','failed':[l[7:160] for l in txt.splitlines() if l.startswith('(fail)')][:8]}
    res['mutants'][name]=r
    for f in SRC: shutil.copy(SAVE[f],P(f)); assert filecmp.cmp(SAVE[f],P(f),shallow=False)
finally:
  for f in SRC: shutil.copy(SAVE[f],P(f))
res['restored']=all(filecmp.cmp(SAVE[f],P(f),shallow=False) for f in SRC)
print(json.dumps(res,indent=1))
