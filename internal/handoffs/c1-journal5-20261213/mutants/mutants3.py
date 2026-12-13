import subprocess, os, re, json, sys
ROOT='/var/tmp/c1/wt'
SCANS='test/engine-parity/c1-effect-scans.test.ts'
CAP='test/engine-parity/c1-effect-pass-capacity.test.ts'
M=[
 ('M1 constant-[] recovery scan','src/core/persistence/effect-recovery-scan.ts',"  const cursor = cursors.get(engine);\n","  return [];\n  const cursor = cursors.get(engine);\n"),
 ('M2 ignored ties (no id tie-break)','src/core/engine-sql/persistence-effect-scans.ts',"ORDER BY e.next_attempt_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED","ORDER BY e.next_attempt_at LIMIT 1 FOR UPDATE OF e SKIP LOCKED"),
 ('M3 text-order id tie-break','src/core/engine-sql/persistence-effect-scans.ts',"ORDER BY e.next_attempt_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED","ORDER BY e.next_attempt_at,e.id::text LIMIT 1 FOR UPDATE OF e SKIP LOCKED"),
 ('M4 expired-lease double claim (lease <= now)','src/core/engine-sql/persistence-effect-scans.ts',"e.state='running' AND e.claim_expires_at<now()","e.state='running' AND e.claim_expires_at<=now()"),
 ('M5 lost late completion (complete needs a live lease)','src/core/engine-sql/persistence-effect-worker.ts',"outcome=$3::text::jsonb,updated_at=now() WHERE id=$1 AND execution_token=$2::uuid AND recovery IS NULL","outcome=$3::text::jsonb,updated_at=now() WHERE id=$1 AND execution_token=$2::uuid AND claim_expires_at>now() AND recovery IS NULL"),
 ('M6 complete ignores the token','src/core/engine-sql/persistence-effect-worker.ts',"outcome=$3::text::jsonb,updated_at=now() WHERE id=$1 AND execution_token=$2::uuid AND recovery IS NULL","outcome=$3::text::jsonb,updated_at=now() WHERE id=$1 AND $2::uuid IS NOT NULL AND recovery IS NULL"),
 ('M7 renew ignores the token','src/core/engine-sql/persistence-effect-worker.ts',"WHERE id=$1 AND execution_token=$2::uuid AND state='running' AND recovery IS NULL","WHERE id=$1 AND $2::uuid IS NOT NULL AND state='running' AND recovery IS NULL"),
 ('M8 recovery scan never wraps','src/core/persistence/effect-recovery-scan.ts',"  if (!rows.length && cursor?.hostId === hostId) rows = await scan(null);\n",""),
 ('M9 batch re-arm repeats','src/core/engine-sql/remote-links.ts',"    AND NOT (data ? 'batch_reconciled') AND recovery IS NULL","    AND recovery IS NULL"),
 ('M10 mirror gate dropped','src/core/engine-sql/persistence-effect-scans.ts',"mirror.state IN ('queued','running')))","mirror.state IN ('queued','running') AND false))"),
 ('M11 dead owners ignored','src/core/engine-sql/persistence-effect-scans.ts',"=ANY($2::text[])) AND e.next_attempt_at<=now()","=ANY($2::text[]) AND false) AND e.next_attempt_at<=now()"),
 ('M12 busy streak never resets','src/core/persistence/effect-journal.ts',"now - last < 2 * BUSY_RETRY_MAX_MS ?","true ?"),
 ('M13 recovery scan ignores the host','src/core/engine-sql/persistence-effect-scans.ts',"WHERE e.recovery IS NOT NULL AND w.owner_host_id=$1::uuid AND","WHERE e.recovery IS NOT NULL AND $1::uuid IS NOT NULL AND",SCANS),
 ('M14 recovery scan ignores the due time','src/core/engine-sql/persistence-effect-scans.ts',"AND w.owner_host_id=$1::uuid AND e.next_attempt_at<=now()\n","AND w.owner_host_id=$1::uuid\n",SCANS),
 ('M15 gated scan ignores the allowed codes','src/core/engine-sql/persistence-effect-scans.ts',"<>ALL($3::text[]))\n       LIMIT 100","<>ALL($3::text[]) AND false)\n       LIMIT 100",SCANS),
 ('M16 gated scan ignores the host','src/core/engine-sql/persistence-effect-scans.ts',"AND e.error_code='targets_parked' AND w.owner_host_id=$1::uuid","AND e.error_code='targets_parked' AND $1::uuid IS NOT NULL",SCANS),
 ('M17 no pass-limit clamp','src/core/persistence/effects.ts',"const limit = Math.max(1, Math.min(opts.limit ?? 2, 20));","const limit = opts.limit ?? 2;",CAP),
 ('M18 no skipped-target cap','src/core/persistence/effects.ts',"COALESCE(data->'skipped','[]'::jsonb))<$4`","COALESCE(data->'skipped','[]'::jsonb))<$4+100000`",CAP),
 ('M19 Git group one over the size','src/core/persistence/effects.ts',"GIT_GROUP_SIZE - 1, opts.deadOwners","GIT_GROUP_SIZE, opts.deadOwners",CAP),
 ('M20 recoveries outside the pass budget','src/core/persistence/effects.ts',"if (claimed) { attempted++; touched.add(claimed.request_id); }","if (claimed) { touched.add(claimed.request_id); }",CAP),
 ('M21 no upper pass-limit bound','src/core/persistence/effects.ts',"const limit = Math.max(1, Math.min(opts.limit ?? 2, 20));","const limit = Math.max(1, opts.limit ?? 2);",CAP),
 ('M22 no lower pass-limit bound','src/core/persistence/effects.ts',"const limit = Math.max(1, Math.min(opts.limit ?? 2, 20));","const limit = Math.max(0, Math.min(opts.limit ?? 2, 20));",CAP),
]
env=dict(os.environ)
env.update(DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test_dev',GBRAIN_TEST_ALLOW_DATABASE_URL='1',GBRAIN_TEST_BACKENDS=os.environ.get('MUT_BACKENDS','pglite,postgres'),GBRAIN_TEST_RUST_ARM='1',GBRAIN_TEST_RUST_ENGINE_ADDON=os.environ.get('MUT_ADDON','/var/tmp/addons/a1-rebuild.node'),TMPDIR='/var/tmp')
mode=os.environ.get('MUT_BACKENDS','pglite,postgres')
if mode=='postgres': env['GBRAIN_TEST_BACKEND']='postgres'
if mode=='pglite': env.pop('DATABASE_URL',None); env.pop('GBRAIN_TEST_BACKEND',None)
import hashlib
def h(p): return hashlib.sha256(open(os.path.join(ROOT,p),'rb').read()).hexdigest()[:16]
ORA='test/helpers/effect-order-oracle.ts'; TST='test/effect-order-model.test.ts'
out=[]
only=__import__('sys').argv[1:]
for spec in M:
  name,path,old,new=spec[:4]; target=spec[4] if len(spec)>4 else TST
  if only and name.split()[0] not in only: continue
  f=os.path.join(ROOT,path); src=open(f).read(); before=(h(ORA),h(TST))
  n=src.count(old)
  if n!=1: out.append((name,'NOT APPLIED count=%d'%n)); continue
  open(f,'w').write(src.replace(old,new))
  try:
    r=subprocess.run(['bun','test','--timeout=120000',target],cwd=ROOT,env=env,capture_output=True,text=True,timeout=300)
    txt=r.stdout+r.stderr
  finally:
    open(f,'w').write(src)
  p=re.search(r'^ (\d+) pass',txt,re.M); fl=re.search(r'^ (\d+) fail',txt,re.M)
  fails=[l.split(' > ')[-1][:90] for l in txt.splitlines() if l.startswith('(fail)')]
  after=(h(ORA),h(TST)); clean=open(f).read()==src
  out.append((name,'rc=%d pass=%s fail=%s'%(r.returncode,p and p.group(1),fl and fl.group(1)),'target %s oracle %s->%s test %s->%s src_restored=%s'%(target,before[0],after[0],before[1],after[1],clean),fails))
  open('/var/tmp/c1/om/mutant-%s-%s.txt'%(name.split()[0],mode.replace(',','-')),'w').write(txt)
for o in out: print(json.dumps(o))
