import subprocess, shutil, filecmp, hashlib, os, json, sys, re
R=os.environ.get('R','/var/tmp/j14/wt-k'); EV=os.environ.get('EV','/var/tmp/j14/ev/k2/mut/')
os.makedirs(EV, exist_ok=True)
T='test/engine-parity/c1-withdrawal-discovery.test.ts'
F='src/core/facts/withdrawal-discovery.ts'; E='src/core/engine-sql/withdrawal-discovery.ts'
C='src/core/rust-engine/store-members/chunk-queries.ts'; W='src/core/rust-engine/store-members/withdrawal-discovery.ts'
M_='src/core/rust-engine/members.ts'; I='src/core/rust-engine/store-members/index.ts'
PF='src/core/pglite-engine/facade-members.ts'; QF='src/core/postgres-engine/facade-members.ts'
A='src/core/rust-engine/member-access.ts'
P=lambda p: R+'/'+p
SRC=[F,E,C,W,M_,I,PF,QF,A]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
def rep(f,a,c,t=T):
    assert src[f].count(a)==1,a; return ({f:src[f].replace(a,c)},t)
FAC="return withdrawalDiscoveryImpl.listWithdrawalChunks(this, sourceId, keys, opts); }"
M={
 # swapped sites (facts/withdrawal-discovery.ts), killed through the discovery case
 'K2a-site-provenance-keys-empty': rep(F, "kind: 'provenance_pages', sourceId, keys });", "kind: 'provenance_pages', sourceId, keys: [] });"),
 'K2b-site-inline-after-skips': rep(F, "kind: 'inline_fence_pages', sourceId, keys, after, limit", "kind: 'inline_fence_pages', sourceId, keys, after: after + 2 ** 30, limit"),
 'K2c-site-inline-subjects-narrowed': rep(F, "kind: 'inline_fence_pages', sourceId, keys, after, limit: WITHDRAWAL_LIMITS.batch, subjects });", "kind: 'inline_fence_pages', sourceId, keys, after, limit: WITHDRAWAL_LIMITS.batch, subjects: ['people/e-example'] });"),
 'K2d-site-segment-after-skips': rep(F, "kind: 'segment_fence_rows', sourceId, keys, after, limit", "kind: 'segment_fence_rows', sourceId, keys, after: [after[0] + 2 ** 30, after[1]], limit"),
 'K2e-site-segment-subjects-narrowed': rep(F, "kind: 'segment_fence_rows', sourceId, keys, after, limit: WITHDRAWAL_LIMITS.batch, subjects });", "kind: 'segment_fence_rows', sourceId, keys, after, limit: WITHDRAWAL_LIMITS.batch, subjects: ['people/e-example'] });"),
 'K2f-site-chunks-keys-empty': rep(F, "engine.listWithdrawalChunks(sourceId, keys, {", "engine.listWithdrawalChunks(sourceId, [], {"),
 'K2g-site-chunks-after-skips': rep(F, "engine.listWithdrawalChunks(sourceId, keys, { after, limit", "engine.listWithdrawalChunks(sourceId, keys, { after: after + 2 ** 30, limit"),
 'K2h-site-chunks-limit-zero': rep(F, "{ after, limit: WITHDRAWAL_LIMITS.batch, subjects });\n    await match(chunks", "{ after, limit: 0, subjects });\n    await match(chunks"),
 'K2i-site-chunks-subjects-narrowed': rep(F, "{ after, limit: WITHDRAWAL_LIMITS.batch, subjects });\n    await match(chunks", "{ after, limit: WITHDRAWAL_LIMITS.batch, subjects: ['people/e-example'] });\n    await match(chunks"),
 # new engine-sql statements (PGLite and Postgres)
 'K2j-sql-provenance-keys-unbound': rep(E, "case 'provenance_pages': return { text: PROVENANCE_PAGES_SQL, params: [read.sourceId, JSON.stringify(read.keys)] };", "case 'provenance_pages': return { text: PROVENANCE_PAGES_SQL, params: [read.sourceId, '[]'] };"),
 'K2k-sql-inline-after-limit-swapped': rep(E, "params: [read.sourceId, JSON.stringify(read.keys), read.after, read.limit, read.subjects] };", "params: [read.sourceId, JSON.stringify(read.keys), read.limit, read.after, read.subjects] };"),
 'K2l-sql-segment-after-order-swapped': rep(E, "params: [read.sourceId, JSON.stringify(read.keys), read.after[0], read.limit, read.subjects, read.after[1]] };", "params: [read.sourceId, JSON.stringify(read.keys), read.after[1], read.limit, read.subjects, read.after[0]] };"),
 'K2m-sql-chunks-after-limit-swapped': rep(E, "[sourceId, JSON.stringify(keys), opts.after, opts.limit, opts.subjects]", "[sourceId, JSON.stringify(keys), opts.limit, opts.after, opts.subjects]"),
 'K2n-sql-chunks-subjects-dropped': rep(E, "[sourceId, JSON.stringify(keys), opts.after, opts.limit, opts.subjects]", "[sourceId, JSON.stringify(keys), opts.after, opts.limit, null]"),
 # Rust member mapping
 'K2o-rust-chunks-subject-star': rep(C, "keys.map(k => ({ subject: k.subject, patterns: k.patterns }))", "keys.map(k => ({ subject: '*', patterns: k.patterns }))"),
 'K2p-rust-chunks-page-id-from-id': rep(C, "page_id: Number(r.page_id) }", "page_id: Number(r.id) }"),
 'K2q-rust-chunks-after-dropped': rep(C, "after: opts.after, limit:", "after: 0, limit:"),
 'K2r-rust-discovery-ids-unmapped': rep(W, "case 'provenance_pages': case 'claim_matches': case 'inline_fence_pages': case 'segment_fence_rows': return numbered(rows, ['id']);", "case 'provenance_pages': case 'claim_matches': case 'inline_fence_pages': case 'segment_fence_rows': return numbered(rows, ['id']).map(r => ({ ...r, id: String(r.id) }));"),
 # member classes and wiring
 'K2s-members-chunks-raw-sql': rep(M_, "  listWithdrawalChunks: 'chunks',\n", "  listWithdrawalChunks: 'raw_sql',\n"),
 'K2t-members-discovery-raw-sql': rep(M_, "  readWithdrawalDiscovery: 'facts',\n", "  readWithdrawalDiscovery: 'raw_sql',\n"),
 'K2u-store-index-spread-dropped': rep(I, "...c1Journal, ...withdrawalDiscovery, ...c1CarryPurge", "...c1Journal, ...c1CarryPurge"),
 'K2v-pglite-facade-keys-dropped': rep(PF, FAC, "return withdrawalDiscoveryImpl.listWithdrawalChunks(this, sourceId, [], opts); }"),
 'K2w-postgres-facade-keys-dropped': rep(QF, FAC, "return withdrawalDiscoveryImpl.listWithdrawalChunks(this, sourceId, [], opts); }"),
 'K2x-read-members-dropped': rep(A, "  'readWithdrawalDiscovery', 'listWithdrawalChunks',\n", "", 'test/rust-engine-member-access.test.ts'),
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
