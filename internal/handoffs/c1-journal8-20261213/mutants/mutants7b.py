import subprocess, os, re, json, sys, hashlib
ROOT='/code/wt-c1-journal'
TST='test/effect-order-model.test.ts'
SCANS='test/engine-parity/c1-effect-scans.test.ts'
CAP='test/engine-parity/c1-effect-pass-capacity.test.ts'
SERVED='test/engine-parity/c1-effect-pass-served.test.ts'
P5='test/part5-rule409-reachable-guards.test.ts'
PBR='test/engine-parity/c1-carry-page-batch-read.test.ts'
SWF='test/shadow-wanted-links-follow.test.ts'
WLID='test/wanted-links-rows-sql-identity.test.ts'
EFF='src/core/persistence/effects.ts'
lane5=open('/var/tmp/h8/internal/handoffs/c1-journal5-20261213/mutants/mutants3.py').read()
ns={}; exec(lane5[lane5.index('M=['):lane5.index('\n]\n')+3].replace('SCANS',repr(SCANS)).replace('CAP',repr(CAP)),{},ns)
M=[]
for spec in ns['M']:
  name,path,old,new=spec[:4]; M.append((name,[(path,old,new)],[spec[4] if len(spec)>4 else TST]))
G="engine.kind === 'rust' && effect.kind !== 'embedding' && isEngineCapabilityRefusal(error)"
M+=[
 ('MR1 recordFailure guard drops the Rust test',[(EFF,G,"effect.kind !== 'embedding' && isEngineCapabilityRefusal(error)")],[SERVED]),
 ('MR2 recordFailure fails a refused embedding at once',[(EFF,G,"engine.kind === 'rust' && isEngineCapabilityRefusal(error)")],[SERVED]),
 ('MR3 recordFailure Rust branch removed',[(EFF,G,"false && "+G)],[SERVED]),
 ('MR4 claim rethrow without the Rust test',[(EFF,"else if (engine.kind === 'rust') rethrowCapabilityRefusal(error);","else rethrowCapabilityRefusal(error);")],[SERVED]),
 ('MR5 claim else branch removed',[(EFF," else if (engine.kind === 'rust') rethrowCapabilityRefusal(error);","")],[SERVED]),
 ('MR6 keepRefusal without the Rust test',[(EFF,"if (!refusal && engine.kind === 'rust' && isEngineCapabilityRefusal(error))","if (!refusal && isEngineCapabilityRefusal(error))")],[SERVED]),
 ('MR7 keepRefusal no-op',[(EFF,"const keepRefusal = (error: unknown) => { if","const keepRefusal = (error: unknown) => { return; if")],[SERVED]),
 ('MR8 legacy gate re-added',[(EFF,"import { isEngineCapabilityRefusal, rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';","import { isEngineCapabilityRefusal, rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';\nimport { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';"),
   (EFF,"  // #6696 (A1): every request whose effect this pass claimed","  requireLegacyPart5Sql(engine, 'hasRearmableTargets');\n  // #6696 (A1): every request whose effect this pass claimed")],[TST,CAP,P5,SERVED]),
 ('MR9 cleanup refusal wins over the pass error',[(EFF,"  if ('error' in pass) throw pass.error;\n  if (refusal) throw refusal.error;","  if (refusal) throw refusal.error;\n  if ('error' in pass) throw pass.error;")],[SERVED]),
 ('MR10 wanted-links-store back to raw executeRaw',[('src/core/wanted-links-store.ts','@FILE','/var/tmp/h8/mut/gm/wanted-links-store.before.ts')],[SWF,PBR,SERVED]),
 ('MR11 replaceWantedLinkRows adapter unregistered',[('src/core/rust-engine/store-members/index.ts',"...linkQueries, ...wantedLinks,","...linkQueries,")],[PBR,SERVED]),
 ('MR12 OAuth fence reads null',[('src/core/rust-engine/store-members/page-visibility.ts',"if (principal.kind === 'oauth_client') return refuseMember(","if (principal.kind === 'oauth_client') return null; if (principal.kind === 'oauth_client') return refuseMember(")],[SERVED]),
 ('MR13 fence id skips uuidText',[('src/core/rust-engine/store-members/page-visibility.ts',"const id = uuidText(principal.id);","const id = principal.id.toLowerCase();")],[SERVED]),
 ('MR14 moved DELETE text drifts',[('src/core/engine-sql/wanted-links.ts',"      WHERE w.origin_page_id = $1\n","      WHERE w.origin_page_id = $1 \n")],[WLID]),
 ('MR15 moved INSERT binds undefined readAt',[('src/core/engine-sql/wanted-links.ts',"replacement.readAt ?? null]","replacement.readAt]")],[WLID]),
]
env=dict(os.environ)
env.update(DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_mut',GBRAIN_TEST_ALLOW_DATABASE_URL='1',GBRAIN_TEST_BACKENDS='pglite,postgres',GBRAIN_TEST_RUST_ARM='1',GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/gbrain_engine.11542af2.node',TMPDIR='/var/tmp',PART5_RULE409_REACHABLE_PRODUCT='1')
def h(p): return hashlib.sha256(open(os.path.join(ROOT,p),'rb').read()).hexdigest()[:16]
ORA='test/helpers/effect-order-oracle.ts'
only=sys.argv[1:]
for name,edits,targets in M:
  if only and name.split()[0] not in only: continue
  orig={}
  ok=True
  for path,old,new in edits:
    f=os.path.join(ROOT,path); src=orig.get(f) or open(f).read(); orig.setdefault(f,src)
  cur={f:s for f,s in orig.items()}
  for path,old,new in edits:
    f=os.path.join(ROOT,path)
    if old=='@FILE': cur[f]=open(new).read(); continue
    n=cur[f].count(old)
    if n!=1: ok=False; print(json.dumps((name,'NOT APPLIED count=%d'%n,path))); break
    cur[f]=cur[f].replace(old,new)
  if not ok: continue
  before=(h(ORA),h(TST))
  res=[]
  try:
    for f,s in cur.items(): open(f,'w').write(s)
    for t in targets:
      try:
        r=subprocess.run(['bun','test','--timeout=120000',t],cwd=ROOT,env=env,capture_output=True,text=True,timeout=600); txt=r.stdout+r.stderr; rc=r.returncode
      except subprocess.TimeoutExpired: txt='timeout'; rc='timeout'
      p=re.search(r'^ (\d+) pass',txt,re.M); fl=re.search(r'^ (\d+) fail',txt,re.M)
      fails=[l.split(' > ')[-1][:80] for l in txt.splitlines() if l.startswith('(fail)')]
      res.append(dict(target=t.split('/')[-1],rc=rc,pass_=p and p.group(1),fail=fl and fl.group(1),fails=fails[:4]))
      open('/var/tmp/h8/evidence/b/mut7/%s-%s.txt'%(name.split()[0],t.split('/')[-1]),'w').write(txt)
  finally:
    for f,s in orig.items(): open(f,'w').write(s)
  restored=all(open(f).read()==s for f,s in orig.items())
  killed=any(x['rc']!=0 for x in res)
  print(json.dumps(dict(m=name,killed=killed,restored=restored,oracle=before[0],test=before[1],res=res)),flush=True)
