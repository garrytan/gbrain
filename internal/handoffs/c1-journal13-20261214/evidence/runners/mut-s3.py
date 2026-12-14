import subprocess, shutil, filecmp, hashlib, os, json
R='/code/garrytan/gbrain'; T='test/engine-parity/c1-host-consumers.test.ts'
CH=R+'/src/core/persistence/consumer-heartbeat.ts'; CJ=R+'/src/core/rust-engine/store-members/c1-journal.ts'; MA=R+'/src/core/rust-engine/member-access.ts'
FILES=[CH,CJ,MA]; SAVE={f:'/var/tmp/j13/ev/s3/mut/'+os.path.basename(f)+'.orig' for f in FILES}
for f in FILES: shutil.copy(f,SAVE[f])
src={f:open(SAVE[f]).read() for f in FILES}
head=subprocess.run(['git','-C',R,'show','3d9040f1cbc6e605d434a63fbdcc7fe51ae2a4d2:src/core/persistence/consumer-heartbeat.ts'],capture_output=True,text=True,check=True).stdout
def rep(f,a,b):
    assert src[f].count(a)==1,a; return {f:src[f].replace(a,b)}
C="const rows = await engine.listHostConsumerRows(hostId, { signal: opts.signal }) as RawRow[];"
J="export const listHostConsumerRows: Member<'listHostConsumerRows'> = () => Promise.resolve([]);"
M={
 'M1-caller-reverted': {CH: head},
 'M2-rust-member-touches-brain': rep(CJ,J,"export const listHostConsumerRows: Member<'listHostConsumerRows'> = (brain) => Promise.resolve((brain as unknown as { rows?: never[] }).rows ?? []);"),
 'M3-rust-member-answers-a-row': rep(CJ,J,"export const listHostConsumerRows: Member<'listHostConsumerRows'> = () => Promise.resolve([{ host_id: 'x' } as never]);"),
 'M4-not-served-in-member-access': rep(MA,"\n  'listHostConsumerRows',",""),
 'M5-signal-dropped': rep(CH,C,"const rows = await engine.listHostConsumerRows(hostId, {}) as RawRow[];"),
 'M6-host-replaced': rep(CH,C,"const rows = await engine.listHostConsumerRows('00000000-0000-4000-8000-000000000000', { signal: opts.signal }) as RawRow[];"),
 'M7-pglite-early-return-removed': rep(CH,"  if (engine.kind === 'pglite') return [];\n  const rows = await engine.listHostConsumerRows","  const rows = await engine.listHostConsumerRows"),
}
env=dict(os.environ, DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mut', GBRAIN_TEST_ALLOW_DATABASE_URL='1', GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.d938fc48.node', TMPDIR='/var/tmp', PATH=os.path.expanduser('~/.bun/bin')+':'+os.environ['PATH'])
h=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
res={'bun':subprocess.run(['bun','--version'],env=env,capture_output=True,text=True).stdout.strip(),'oracle_test_sha':h(R+'/'+T),'src_sha':{os.path.basename(f):h(SAVE[f]) for f in FILES},'mutants':{}}
try:
  for name,files in M.items():
    for f,body in files.items(): open(f,'w').write(body)
    out=f'/var/tmp/j13/ev/s3/mut/{name}.out'
    with open(out,'w') as o: rc=subprocess.run(['bun','test',T],cwd=R,env=env,stdout=o,stderr=subprocess.STDOUT).returncode
    txt=open(out).read()
    fails=[l for l in txt.splitlines() if l.startswith('(fail)')]
    res['mutants'][name]={'rc':rc,'verdict':'KILLED' if rc!=0 else 'SURVIVED','mutant_sha':h(list(files)[0]),'failed':[f[7:70] for f in fails]}
    for f in FILES: shutil.copy(SAVE[f],f); assert filecmp.cmp(SAVE[f],f,shallow=False)
finally:
  for f in FILES: shutil.copy(SAVE[f],f)
res['restored']=all(filecmp.cmp(SAVE[f],f,shallow=False) for f in FILES)
print(json.dumps(res,indent=1))
