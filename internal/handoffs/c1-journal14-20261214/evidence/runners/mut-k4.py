import subprocess, shutil, filecmp, hashlib, os, json, sys, re
R=os.environ.get('R','/var/tmp/j14/wt-k'); EV=os.environ.get('EV','/var/tmp/j14/ev/k4/mut/')
os.makedirs(EV, exist_ok=True)
T='test/engine-parity/c1-forget-k4.test.ts'
MM='src/core/persistence/memory-mutations.ts'; FP='src/core/persistence/forget-prepare.ts'
PU='src/core/people/purge.ts'; SA='src/core/facts/similar-active.ts'
EM='src/core/engine-sql/memory-mutation-reads.ts'; ET='src/core/engine-sql/trust-withdrawals.ts'
SM='src/core/rust-engine/store-members/memory-mutation-reads.ts'; SP='src/core/rust-engine/store-members/facts-purge.ts'
ST='src/core/rust-engine/store-members/trust-withdrawals.ts'
M_='src/core/rust-engine/members.ts'; A='src/core/rust-engine/member-access.ts'; WM='src/shadow/write-map.ts'
PF='src/core/pglite-engine/facade-members.ts'; QF='src/core/postgres-engine/facade-members.ts'
CR='src/core/rust-engine/owner-ipc/confirming-reads.ts'
P=lambda p: R+'/'+p
SRC=[MM,FP,PU,SA,EM,ET,SM,SP,ST,M_,A,WM,PF,QF,CR]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
def rep(f,a,c,t=T):
    assert src[f].count(a)==1,(f,a); return ({f:src[f].replace(a,c)},t)
CRT='test/rust-owner-ipc-confirming-reads.test.ts'; MAT='test/rust-engine-member-access.test.ts'
M={
 # D: memory-mutations.ts:546
 'K4a-site-D-struck-empty': rep(MM, "await ctx.engine.hasLiveFileBackedPage(sourceId, struck)", "await ctx.engine.hasLiveFileBackedPage(sourceId, [])"),
 'K4b-site-D-negated': rep(MM, "struck.length > 0 && await ctx.engine.hasLiveFileBackedPage(sourceId, struck)", "struck.length > 0 && !(await ctx.engine.hasLiveFileBackedPage(sourceId, struck))"),
 # E: forget-prepare.ts:196
 'K4c-site-E-note-on-id-only': rep(FP, "await tx.appendFactForgetReason(expiredId, sourceId,", "await tx.appendFactForgetReason(id, sourceId,"),
 'K4d-site-E-first-copy-only': rep(FP, "for (const expiredId of expiredIds) await", "for (const expiredId of expiredIds.slice(0, 1)) await"),
 # F: people/purge.ts skip
 'K4e-site-F-skip-dropped': rep(PU, "if (!factIds.length || isRustEngineKind(tx.kind)) return 0;", "if (!factIds.length) return 0;"),
 # G: similar-active.ts
 'K4f-site-G-limit-zero': rep(SA, "minCosine: CONFLICT_MIN_COSINE, limit: SIMILAR_ACTIVE_LIMIT });", "minCosine: CONFLICT_MIN_COSINE, limit: 0 });"),
 'K4g-site-G-min-cosine-zero': rep(SA, "minCosine: CONFLICT_MIN_COSINE, limit: SIMILAR_ACTIVE_LIMIT });", "minCosine: 0, limit: SIMILAR_ACTIVE_LIMIT });"),
 # SQL members (PGLite and Postgres)
 'K4h-sql-filebacked-path-dropped': rep(EM, " AND deleted_at IS NULL AND source_path IS NOT NULL LIMIT 1`", " AND deleted_at IS NULL LIMIT 1`"),
 'K4i-sql-reason-source-dropped': rep(ET, "WHERE id=$1 AND source_id=$2`, [id, sourceId, note]", "WHERE id=$1 AND $2::text IS NOT NULL`, [id, sourceId, note]"),
 'K4j-pglite-facade-similar-limit': rep(PF, "return factsPurgeImpl.listSimilarActiveFacts(this.rawRead, opts); }", "return factsPurgeImpl.listSimilarActiveFacts(this.rawRead, { ...opts, limit: 1 }); }"),
 'K4k-postgres-facade-similar-limit': rep(QF, "return factsPurgeImpl.listSimilarActiveFacts(this.executeRaw.bind(this), opts); }", "return factsPurgeImpl.listSimilarActiveFacts(this.executeRaw.bind(this), { ...opts, limit: 1 }); }"),
 'K4l-pglite-facade-reason-noop': rep(PF, "appendFactForgetReason(id: number, sourceId: string, note: string) { return trustWithdrawalsImpl.appendFactForgetReason(this.engineSql, id, sourceId, note); }", "appendFactForgetReason(id: number, sourceId: string, note: string) { void id; void sourceId; void note; return Promise.resolve(); }"),
 'K4m-postgres-facade-reason-noop': rep(QF, "appendFactForgetReason(id: number, sourceId: string, note: string) { return trustWithdrawalsImpl.appendFactForgetReason(this.autocommitSql, id, sourceId, note); }", "appendFactForgetReason(id: number, sourceId: string, note: string) { void id; void sourceId; void note; return Promise.resolve(); }"),
 'K4n-pglite-facade-filebacked-false': rep(PF, "async hasLiveFileBackedPage(sourceId: string, slugs: readonly string[]) { return memoryMutationReads.hasLiveFileBackedPage(this, sourceId, slugs); }", "async hasLiveFileBackedPage(sourceId: string, slugs: readonly string[]) { void sourceId; void slugs; return false; }"),
 'K4o-postgres-facade-filebacked-false': rep(QF, "async hasLiveFileBackedPage(sourceId: string, slugs: readonly string[]) { return memoryMutationReads.hasLiveFileBackedPage(this, sourceId, slugs); }", "async hasLiveFileBackedPage(sourceId: string, slugs: readonly string[]) { void sourceId; void slugs; return false; }"),
 # Rust store members
 'K4p-rust-filebacked-slugs-empty': rep(SM, "brain.hasLiveFileBackedPage(sourceId, [...slugs])", "brain.hasLiveFileBackedPage(sourceId, [])"),
 'K4q-rust-reason-note-blank': rep(ST, "brain.appendFactForgetReason(id, sourceId, note)", "brain.appendFactForgetReason(id, sourceId, '')"),
 'K4r-rust-reason-integer-check-dropped': rep(ST, "  requireInteger('appendFactForgetReason', 'fact id', id);\n", ""),
 'K4s-rust-similar-min-cosine-zero': rep(SP, "remote: opts.remote, minCosine: opts.minCosine, limit: opts.limit, excludePrivate }", "remote: opts.remote, minCosine: 0, limit: opts.limit, excludePrivate }"),
 'K4t-rust-similar-remote-false': rep(SP, "remote: opts.remote, minCosine: opts.minCosine, limit: opts.limit, excludePrivate }", "remote: false, minCosine: opts.minCosine, limit: opts.limit, excludePrivate }"),
 # member classes and registries
 'K4u-members-filebacked-raw-sql': rep(M_, "  hasLiveFileBackedPage: 'pages',\n", "  hasLiveFileBackedPage: 'raw_sql',\n"),
 'K4v-members-similar-raw-sql': rep(M_, "  listSimilarActiveFacts: 'facts',\n", "  listSimilarActiveFacts: 'raw_sql',\n"),
 'K4w-members-reason-raw-sql': rep(M_, "  appendFactForgetReason: 'facts',\n", "  appendFactForgetReason: 'raw_sql',\n"),
 'K4x-read-members-dropped': rep(A, "  'hasLiveFileBackedPage', 'listSimilarActiveFacts',\n", "", MAT),
 'K4y-write-member-dropped': rep(A, "  'appendFactForgetReason',\n  // The true-up", "  // The true-up", MAT),
 'K4z-write-map-unmapped-dropped': rep(WM, "  'appendFactForgetReason',\n", "", 'test/shadow-follow-producer.test.ts'),
 'K4za-confirming-read-dropped': rep(CR, "  appendFactForgetReason: 'isFactWithdrawn for that fact',\n", "", CRT),
 'K4zb-local-only-reads-dropped': rep(CR, "'listWithdrawalChunks', 'hasLiveFileBackedPage', 'listSimilarActiveFacts', 'listCoveredSources'", "'listWithdrawalChunks', 'listCoveredSources'", CRT),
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
    arms=sorted({a for l in fails for a in re.findall(r'\b(pglite|postgres|rust)\b', l)})
    errs=sorted({l.strip()[:200] for l in txt.splitlines() if re.match(r'^(error|\w*Error):', l.strip())})[:6]
    res['mutants'][name]={'test':test,'rc':rc,'verdict':'KILLED' if rc!=0 else 'SURVIVED','arms':arms,'failed':sorted(set(fails)),'errors':errs}
    print(name, res['mutants'][name]['verdict'], arms, len(set(fails)), flush=True)
    for f in SRC: shutil.copy(SAVE[f],P(f)); assert filecmp.cmp(SAVE[f],P(f),shallow=False)
finally:
  for f in SRC: shutil.copy(SAVE[f],P(f))
res['restored']=all(filecmp.cmp(SAVE[f],P(f),shallow=False) for f in SRC)
open(EV+'results.json','w').write(json.dumps(res,indent=1))
print('restored', res['restored'])
