import subprocess, shutil, filecmp, hashlib, os, json
R='/code/garrytan/gbrain'; EV='/var/tmp/j14/ev/s10a/mut-sig/'
os.makedirs(EV, exist_ok=True)
T='test/engine-parity/c1-held-pages.test.ts'; SIG='test/held-read-signals.test.ts'
RS='src/core/rust-engine/store-members/sync-hold-store.ts'; PJ='src/core/engine-sql/persistence-journal.ts'
P=lambda p: R+'/'+p
SRC=[RS,PJ]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
def rep(f,*pairs):
    s=src[f]
    for a,c in pairs:
        assert s.count(a)==1,(f,a); s=s.replace(a,c)
    return {f:s}
RET_PAGES="  return held.map(h => ({ record: h.record as never, revision: revisionOf.get(String(Number(h.pageId))) ?? null }));"
M={
 'R1-pages-drop-revision': (rep(RS,(RET_PAGES,"  return held.map(h => ({ record: h.record as never, revision: null }));")), [T]),
 'R2-pages-flip-order': (rep(RS,(RET_PAGES,RET_PAGES.replace("held.map(","held.reverse().map("))), [T]),
 'R3-pages-swallow-to-empty': (rep(RS,("  const member = 'readHeldPageRows';\n","  const member = 'readHeldPageRows';\n  if (member) return [];\n")), [T]),
 'R4-pages-drop-incarnation-filter': (rep(RS,("ids.has(pageId) && holdSource(sources, record) ?","ids.has(pageId) ?")), [T]),
 'R5-hits-drop-types-field': (rep(RS,("types: [...query.types], terms,","types: [], terms,")), [T]),
 'R6-hits-flip-order': (rep(RS,("  return await storeCall({ member }, () => brain.readHeldHitRows({","  return [...await storeCall({ member }, () => brain.readHeldHitRows({"),("  })) as Array<HeldHitRow<never>>;","  })) as Array<HeldHitRow<never>>].reverse();")), [T]),
 'R7-hits-swallow-to-empty': (rep(RS,("  const member = 'readHeldHitRows';\n","  const member = 'readHeldHitRows';\n  if (member) return [];\n")), [T]),
 'R8-hits-cap-1': (rep(RS,("terms, cap: COVERAGE_COUNT_CAP,","terms, cap: 1,")), [T]),
 'S1-pages-drop-revision': (rep(PJ,("SELECT h.completed_keys->0 AS record, p.knowledge_revision::text AS revision\n      FROM","SELECT h.completed_keys->0 AS record, NULL::text AS revision\n      FROM")), [T,SIG]),
 'S2-pages-flip-order': (rep(PJ,("      ORDER BY h.fingerprint`;","      ORDER BY h.fingerprint DESC`;")), [T,SIG]),
 'S3-pages-swallow-to-empty': (rep(PJ,("  return exec.executeRaw<{ record: R; revision: string | null }>(HELD_PAGES_SQL, [GIT_HOLD_OP, pageIds]);","  return Promise.resolve([]);")), [T,SIG]),
 'S4-hits-drop-type-clause': (rep(PJ,(" OR p.type=ANY($4::text[])","")), [T,SIG]),
 'S5-hits-flip-order': (rep(PJ,("ORDER BY h.fingerprint)","ORDER BY h.fingerprint DESC)")), [T,SIG]),
 'S6-hits-swallow-to-empty': (rep(PJ,("  return exec.executeRaw<HeldHitRow<R>>(HELD_HIT_ROWS_SQL, [GIT_HOLD_OP, query.pageIds, query.sourceIds, query.types, query.patterns]);","  return Promise.resolve([]);")), [T,SIG]),
}
env=dict(os.environ, DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mut', GBRAIN_TEST_ALLOW_DATABASE_URL='1', GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.d938fc48.node', TMPDIR='/var/tmp')
h=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
res={'bun':subprocess.run(['bun','--version'],env=env,capture_output=True,text=True).stdout.strip(),'head':subprocess.run(['git','-C',R,'rev-parse','HEAD'],capture_output=True,text=True).stdout.strip(),'oracle_sha':{x:h(P(x)) for x in [T,SIG]},'mutants':{}}
M={k:(v[0],[SIG]) for k,v in M.items() if k.startswith('S')}
try:
  for name,(files,oracles) in M.items():
    for f,body in files.items(): open(P(f),'w').write(body)
    r={'files':sorted(files),'oracles':{}}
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
