import subprocess, shutil, filecmp, hashlib, os, json, sys, re
R='/var/tmp/j14/wt-k5probe'; EV='/var/tmp/j14/ev/k5/mut2/'
os.makedirs(EV, exist_ok=True)
T=['test/engine-parity/c1-forget-k5.test.ts','test/engine-parity/memory-mutation-reads.test.ts','test/engine-parity/c1-forget-target.test.ts','test/engine-parity/withdrawal-claim-direct.test.ts','test/engine-parity/c1-forget-k4.test.ts']
RF='src/core/rust-engine/store-members/remote-floor.ts'; SM='src/core/rust-engine/store-members/memory-mutation-reads.ts'; SH='src/core/trust/supersede-handlers.ts'
P=lambda p: R+'/'+p
SRC=[RF,SM,SH]
SAVE={f:EV+f.replace('/','_')+'.orig' for f in SRC}
for f in SRC: shutil.copy(P(f),SAVE[f])
src={f:open(SAVE[f]).read() for f in SRC}
def rep(f,a,c):
    assert src[f].count(a)==1,(f,a); return {f:src[f].replace(a,c)}
M={
 'K5a-honorAliases-false': rep(RF, "honorAliases: text.includes(privacyAliasSql('pp'))", "honorAliases: false"),
 'K5b-honorAliases-true': rep(RF, "honorAliases: text.includes(privacyAliasSql('pp'))", "honorAliases: true"),
 'K5c-unscoped-restricted-false': rep(RF, "return floor(unscoped, true);", "return floor(unscoped, false);"),
 'K5d-fresh-restricted-true': rep(RF, "return floor(fresh, restricted);", "return floor(fresh, true);"),
 'K5e-fresh-restricted-negated': rep(RF, "return floor(fresh, restricted);", "return floor(fresh, !restricted);"),
 'K5f-ownerOnly-off': rep(RF, "ownerOnly: ownerOnlyFormIn(text) })", "ownerOnly: 'off' as RemoteFloorOwnerOnly })"),
 'K5g-ownerOnly-closed': rep(RF, "ownerOnly: ownerOnlyFormIn(text) })", "ownerOnly: 'closed' as RemoteFloorOwnerOnly })"),
 'K5h-ownerOnly-fn': rep(RF, "ownerOnly: ownerOnlyFormIn(text) })", "ownerOnly: 'fn' as RemoteFloorOwnerOnly })"),
 'K5i-fresh-skipped': rep(RF, "  if (got === normalizeConceptInputs(fresh)) return floor(fresh, restricted);\n", ""),
 'K5j-refusal-to-unscoped': rep(RF, "  refuseMember(member, 'a remote provenance floor the store does not model (a labelled-only caller or a caller record with pending folder prefixes)');\n", "  return floor(unscoped, true);\n"),
 'K5k-supersede-floor-false': rep(SH, "remoteFloor: input.excludePrivate === true });", "remoteFloor: false });"),
 'K5l-supersede-floor-true': rep(SH, "remoteFloor: input.excludePrivate === true });", "remoteFloor: true });"),
 'K5m-tier-member-floor-null': rep(SM, "const remoteFloor = spec.remoteFloor ? storeRemoteFloor(member) : null;\n  return storeCall({ member }, () => brain.readRemoteForgetTier(", "const remoteFloor = null; void storeRemoteFloor;\n  return storeCall({ member }, () => brain.readRemoteForgetTier("),
 'K5n-target-member-floor-null': rep(SM, "const remoteFloor = !own && spec.remoteFloor ? storeRemoteFloor(member) : null;", "const remoteFloor = null;"),
 'K5o-linked-member-floor-null': rep(SM, "const remoteFloor = spec.remoteFloor ? storeRemoteFloor(member) : null;\n  return storeCall({ member }, () => brain.readLinkedFactCopies(", "const remoteFloor = null;\n  return storeCall({ member }, () => brain.readLinkedFactCopies("),
 'K5p-hidden-member-false': rep(SM, "  return storeCall({ member }, () => brain.hasHiddenFactCopy({ id: spec.id, sourceId: spec.sourceId, remoteFloor }));", "  void remoteFloor; void brain; return Promise.resolve(false);"),
 'K5q-claim-member-floor-null': rep(SM, "const remoteFloor = spec.remoteFloor ? storeRemoteFloor(member) : null;\n  return storeCall({ member }, () => brain.readFactWithdrawalClaim(", "const remoteFloor = null;\n  return storeCall({ member }, () => brain.readFactWithdrawalClaim("),
}
only=sys.argv[1:] or list(M)
env=dict(os.environ, DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mutk5', GBRAIN_TEST_ALLOW_DATABASE_URL='1', GBRAIN_TEST_BACKENDS='pglite,postgres', GBRAIN_TEST_RUST_ARM='1', GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.d8a31de4.node', TMPDIR='/var/tmp')
h=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
res={'head':subprocess.run(['git','-C',R,'rev-parse','HEAD'],capture_output=True,text=True).stdout.strip(),'src_sha':{f:h(P(f)) for f in SRC},'oracle_sha':{t:h(P(t)) for t in T},'mutants':{}}
try:
  for name in only:
    files=M[name]
    for f,body in files.items(): open(P(f),'w').write(body)
    out=EV+name+'.out'
    with open(out,'w') as o:
      try: rc=subprocess.run(['bun','test',*T],cwd=R,env=env,stdout=o,stderr=subprocess.STDOUT,timeout=900).returncode
      except subprocess.TimeoutExpired: rc='timeout'
    txt=open(out).read()
    fails=[l[7:170] for l in txt.splitlines() if l.startswith('(fail)')]
    arms=sorted({a for l in fails for a in re.findall(r'\b(pglite|postgres|rust)\b', l)})
    res['mutants'][name]={'rc':rc,'verdict':'KILLED' if rc!=0 else 'SURVIVED','arms':arms,'failed':sorted(set(fails))}
    print(name, res['mutants'][name]['verdict'], arms, len(set(fails)), flush=True)
    for f in SRC: shutil.copy(SAVE[f],P(f)); assert filecmp.cmp(SAVE[f],P(f),shallow=False)
finally:
  for f in SRC: shutil.copy(SAVE[f],P(f))
res['restored']=all(filecmp.cmp(SAVE[f],P(f),shallow=False) for f in SRC)
open(EV+'results.json','w').write(json.dumps(res,indent=1))
