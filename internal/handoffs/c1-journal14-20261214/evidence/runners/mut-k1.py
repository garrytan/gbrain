import subprocess, shutil, filecmp, hashlib, os, json, sys
R=os.environ.get('R','/var/tmp/j14/wt-k'); EV=os.environ.get('EV','/var/tmp/j14/ev/k1/mut/')
os.makedirs(EV, exist_ok=True)
T='test/engine-parity/c1-forget-withdrawal.test.ts'
W='src/core/facts/withdrawal.ts'
P=lambda p: R+'/'+p
SRC=[W]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
def rep(f,a,c):
    assert src[f].count(a)==1,a; return {f:src[f].replace(a,c)}
M={
 'K1a-plan-claim-worldOnly-flipped': rep(W, "readFactWithdrawalClaim({ id, sourceId, worldOnly, memberPage: memberPage ?? null, remoteFloor: excludePrivate === true });", "readFactWithdrawalClaim({ id, sourceId, worldOnly: !worldOnly, memberPage: memberPage ?? null, remoteFloor: excludePrivate === true });"),
 'K1b-covering-subject-star': rep(W, "hasCoveringFactWithdrawal(sourceId, visibility, fact_hash, fact, subject);", "hasCoveringFactWithdrawal(sourceId, visibility, fact_hash, fact, '*');"),
 'K1c-lockSourceRow-dropped': rep(W, "if (!opts.publication) await tx.lockSourceRow(sourceId);", "if (!opts.publication) void sourceId;"),
 'K1d-writer-claim-unlocked': rep(W, "remoteFloor: opts.excludePrivate === true, lock: true });", "remoteFloor: opts.excludePrivate === true });"),
 'K1e-insert-withdrawnAt-dropped': rep(W, "tx.insertFactWithdrawal(sourceId, row.visibility, row.fact, row.subject, opts.publication?.withdrawnAt ?? null);", "tx.insertFactWithdrawal(sourceId, row.visibility, row.fact, row.subject, null);"),
 'K1f-queue-bref-empty': rep(W, "a_ref: String(id), b_ref: '*' });", "a_ref: String(id), b_ref: '' });"),
 'K1g-effects-dropped': rep(W, "if (opts.requestId && !opts.publication) {", "if (opts.requestId && !opts.publication && false) {"),
}
only=sys.argv[1:] or list(M)
env=dict(os.environ, DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mut', GBRAIN_TEST_ALLOW_DATABASE_URL='1', GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.d938fc48.node', TMPDIR='/var/tmp')
h=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
res={'head':subprocess.run(['git','-C',R,'rev-parse','HEAD'],capture_output=True,text=True).stdout.strip(),'src_sha':{f:h(P(f)) for f in SRC},'oracle_sha':h(P(T)),'mutants':{}}
try:
  for name in only:
    files=M[name]
    for f,body in files.items(): open(P(f),'w').write(body)
    out=EV+name+'.out'
    with open(out,'w') as o:
      try: rc=subprocess.run(['bun','test',T],cwd=R,env=env,stdout=o,stderr=subprocess.STDOUT,timeout=600).returncode
      except subprocess.TimeoutExpired: rc='timeout'
    txt=open(out).read()
    res['mutants'][name]={'rc':rc,'verdict':'KILLED' if rc!=0 else 'SURVIVED','failed':[l[7:120] for l in txt.splitlines() if l.startswith('(fail)')]}
    for f in SRC: shutil.copy(SAVE[f],P(f)); assert filecmp.cmp(SAVE[f],P(f),shallow=False)
finally:
  for f in SRC: shutil.copy(SAVE[f],P(f))
res['restored']=all(filecmp.cmp(SAVE[f],P(f),shallow=False) for f in SRC)
print(json.dumps(res,indent=1))
