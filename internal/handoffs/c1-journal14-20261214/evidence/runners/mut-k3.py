import subprocess, shutil, filecmp, hashlib, os, json, sys, re
R=os.environ.get('R','/var/tmp/j14/wt-k'); EV=os.environ.get('EV','/var/tmp/j14/ev/k3/mut/')
os.makedirs(EV, exist_ok=True)
T='test/engine-parity/c1-withdrawal-pages.test.ts'
F='src/core/facts/withdrawal.ts'; E='src/core/engine-sql/withdrawal-pages.ts'
C='src/core/rust-engine/store-members/chunk-queries.ts'; W='src/core/rust-engine/store-members/withdrawal-pages.ts'
M_='src/core/rust-engine/members.ts'; I='src/core/rust-engine/store-members/index.ts'
PF='src/core/pglite-engine/facade-members.ts'; QF='src/core/postgres-engine/facade-members.ts'
A='src/core/rust-engine/member-access.ts'; WM='src/shadow/write-map.ts'
P=lambda p: R+'/'+p
SRC=[F,E,C,W,M_,I,PF,QF,A,WM]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
def rep(f,a,c,t=T):
    assert src[f].count(a)==1,a; return ({f:src[f].replace(a,c)},t)
FAC="deleteChunksForPages(pageIds: readonly number[]) { return withdrawalPagesImpl.deleteChunksForPages(this, pageIds); }"
NOOP="deleteChunksForPages(pageIds: readonly number[]) { void pageIds; return Promise.resolve(); }"
M={
 # swapped sites (facts/withdrawal.ts), killed through the per-backend withdrawal case
 'K3a-site-segmented-slugs-empty': rep(F, "await tx.listSegmentedPages(sourceId, affected.map(page => page.slug))", "await tx.listSegmentedPages(sourceId, [])"),
 'K3b-site-invalidate-slugs-empty': rep(F, "await tx.invalidateWithdrawnPages(sourceId, affected.map(page => page.slug))", "await tx.invalidateWithdrawnPages(sourceId, [])"),
 'K3c-site-delete-ids-empty': rep(F, "await tx.deleteChunksForPages(inline.map(page => Number(page.id)))", "await tx.deleteChunksForPages([])"),
 'K3d-site-target-ids-empty': rep(F, "kind: 'target_pages', sourceId, ids: segmented.map(page => Number(page.id))", "kind: 'target_pages', sourceId, ids: []"),
 'K3e-site-revision-mapping': rep(F, "knowledge_revision: page.revision }", "knowledge_revision: page.slug }"),
 # new engine-sql statement (PGLite and Postgres)
 'K3f-sql-delete-ids-unbound': rep(E, "[[...pageIds]]", "[[]]"),
 # Rust store members (parity member cases)
 'K3g-rust-segmented-slugs-empty': rep(W, "brain.listSegmentedPages(sourceId, [...slugs])", "brain.listSegmentedPages(sourceId, [])"),
 'K3h-rust-invalidate-slugs-empty': rep(W, "brain.invalidateWithdrawnPages(sourceId, [...slugs])", "brain.invalidateWithdrawnPages(sourceId, [])"),
 'K3i-rust-delete-ids-empty': rep(C, "brain.deleteChunksForPages(ids)", "brain.deleteChunksForPages([])"),
 'K3j-rust-ids-unnumbered': rep(W, "rows.map(row => ({ ...row, id: Number(row.id) }))", "rows.map(row => ({ ...row, id: String(row.id) }))"),
 # member classes and wiring
 'K3k-members-delete-raw-sql': rep(M_, "  deleteChunksForPages: 'chunks',\n", "  deleteChunksForPages: 'raw_sql',\n"),
 'K3l-members-segmented-raw-sql': rep(M_, "  listSegmentedPages: 'facts',\n", "  listSegmentedPages: 'raw_sql',\n"),
 'K3m-members-invalidate-raw-sql': rep(M_, "  invalidateWithdrawnPages: 'facts',\n", "  invalidateWithdrawnPages: 'raw_sql',\n"),
 'K3n-store-index-spread-dropped': rep(I, "...withdrawalDiscovery, ...withdrawalPages, ...c1CarryPurge", "...withdrawalDiscovery, ...c1CarryPurge"),
 'K3o-pglite-facade-noop': rep(PF, FAC, NOOP),
 'K3p-postgres-facade-noop': rep(QF, FAC, NOOP),
 'K3q-read-member-dropped': rep(A, "  'listSegmentedPages',\n", "", 'test/rust-engine-member-access.test.ts'),
 'K3r-write-members-dropped': rep(A, "  'invalidateWithdrawnPages', 'deleteChunksForPages',\n", "", 'test/rust-engine-member-access.test.ts'),
 'K3s-write-map-unmapped-dropped': rep(WM, "  'deleteChunksForPages',\n", "", 'test/shadow-follow-producer.test.ts'),
}
only=sys.argv[1:] or list(M)
env=dict(os.environ, DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mut', GBRAIN_TEST_ALLOW_DATABASE_URL='1', GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.d938fc48.node', TMPDIR='/var/tmp')
h=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
res={'head':subprocess.run(['git','-C',R,'rev-parse','HEAD'],capture_output=True,text=True).stdout.strip(),'src_sha':{f:h(P(f)) for f in SRC},'oracle_sha':h(P(T)),'mutants':{}}
try:
  for name in only:
    files,test=M[name]
    for f,body in files.items(): open(P(f),'w').write(body)
    out=EV+name+'.out'
    with open(out,'w') as o:
      try: rc=subprocess.run(['bun','test',test],cwd=R,env=env,stdout=o,stderr=subprocess.STDOUT,timeout=600).returncode
      except subprocess.TimeoutExpired: rc='timeout'
    txt=open(out).read()
    fails=[l[7:160] for l in txt.splitlines() if l.startswith('(fail)')]
    arms=sorted({a for l in txt.splitlines() if re.search(r'(^error|Error):', l) for a in re.findall(r'\[(pglite|postgres|rust)\]', l)})
    errs=sorted({l.strip()[:200] for l in txt.splitlines() if re.match(r'^(error|\w*Error):', l.strip())})[:6]
    res['mutants'][name]={'test':test,'rc':rc,'verdict':'KILLED' if rc!=0 else 'SURVIVED','arms':arms,'failed':sorted(set(fails)),'errors':errs}
    print(name, res['mutants'][name]['verdict'], arms, flush=True)
    for f in SRC: shutil.copy(SAVE[f],P(f)); assert filecmp.cmp(SAVE[f],P(f),shallow=False)
finally:
  for f in SRC: shutil.copy(SAVE[f],P(f))
res['restored']=all(filecmp.cmp(SAVE[f],P(f),shallow=False) for f in SRC)
open(EV+'results.json','w').write(json.dumps(res,indent=1))
print('restored', res['restored'])
