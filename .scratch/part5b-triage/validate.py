import csv,json,pathlib,hashlib,re,subprocess,datetime
B=pathlib.Path(__file__).parent;ROOT=B.parents[1]
s=json.load(open(B/'summary.json'));rows=list(csv.DictReader(open(B/'part5b-triage.tsv'),delimiter='\t'));old={r['member']:r for r in csv.DictReader(open(B/'input/stops.tsv'),delimiter='\t')};checks=[]
def check(ok,label):
 assert ok,label
 checks.append(label)
check(len(rows)==590 and len({r['member'] for r in rows})==590,'590 exact unique input members')
check({r['member'] for r in rows}==old.keys(),'No denominator deletion or addition')
g=[r for r in rows if r['universe']=='remaining517'];b=[r for r in rows if r['universe']=='baseline73']
check(len(g)==517 and len(b)==73,'Separate residual517 from existing named baseline73')
check(all(r['class'] in 'ABCD' for r in rows),'Zero unclassified')
check(all(r['C1'] in ['true','false'] for r in rows if r['class']=='A'),'Explicit boolean C1 flag on every A')
check(sum(r['class']=='A' and r['C1']=='true' for r in g)==75,'75 A C1=true')
check(sum(r['class']=='A' and r['C1']=='false' for r in g)==267,'267 A C1=false')
check(sum(r['class']=='B' for r in g)==0,'Zero newly named B in old517')
check(sum(r['class']=='C' for r in g)==167 and sum(r['class']=='D' for r in g)==8,'167 deferred C and8 dead D')
check(all(r['class']=='B' for r in b),'73 exact baseline stops remain B')
check(sum(r['previous_unknown']=='true' for r in rows)==21,'All21 former unknowns resolved')
check(all(r['file_line'] and r['command'] for r in rows if r['class']=='A'),'Every A has command and positive raw/equivalent file:line')
check(all(int(r['slice'].split('-')[1])<=6 for r in rows if r['class']=='A' and r['C1']=='true'),'All C1 true are first six slices')
check(all(int(r['slice'].split('-')[1])>=7 for r in rows if r['class']=='A' and r['C1']=='false'),'All C1 false are later slices')
check(all(x['estimated_source_lines']<=15000 for x in s['slices']),'Each proposed source budget at or below15K excluding tests/fixtures')
# Line-coordinate evidence is labelled by source revision. Check current citations actually fit current file bounds.
for r in rows:
 for p,l in re.findall(r'(src/[^\s:;]+\.ts):(\d+)',r['file_line']):
  if r['class']=='D':continue
  f=ROOT/p;part5=pathlib.Path('/code/garrytan/part5b-audit')/p
  check(any(q.is_file() and 1<=int(l)<=len(q.read_text().splitlines()) for q in [f,part5]),'Valid master-or-labelled-Part5 coordinate '+p+':'+l)
# Zero identifier scan with positive historical controls, not zero string occurrences in native tests.
priv=['attributionReads','cleanupSql','entityIdentityRead','linkTemporal','lockingPreparationRead','repairBookkeepingReads','telemetryRead']
for name in priv:
 for tree in [ROOT,pathlib.Path('/code/garrytan/part5b-audit')]:
  hits=[str(p) for p in (tree/'src').rglob('*.ts') if re.search(r'\b'+name+r'\b',p.read_text())]
  check(not hits,'D zero current src identifier hits '+name+' @ '+str(tree))
 check(any(re.search(r'\b'+name+r'\b',p.read_text()) for p in [pathlib.Path('/code/garrytan/part5b-original/src/core/pglite-engine.ts'),pathlib.Path('/code/garrytan/part5b-original/src/core/postgres-engine.ts')]),'D positive historical control '+name)
pins=json.load(open(B/'exact-stop-recheck.json'))
check(len(pins['pins'])==73 and all(pins['pins'].values()),'73 exact literal guard/assertion source pin pairs')
remote=subprocess.check_output(['git','ls-remote','--heads','origin','master','vorflux/part5-pr'],cwd=ROOT,text=True,timeout=60)
heads={line.split()[1]:line.split()[0] for line in remote.splitlines()}
check(heads['refs/heads/master']==s['master'],'Current origin master matches audited pin')
check(heads['refs/heads/vorflux/part5-pr']==s['part5'],'Newest origin Part5 head matches audited pin')
tracked=subprocess.check_output(['git','diff','--name-only'],cwd=ROOT,text=True,timeout=30)
check(not tracked.strip(),'No tracked production/source edits')
files={str(p.relative_to(B)):hashlib.sha256(p.read_bytes()).hexdigest() for p in (B/'input').iterdir() if p.is_file()}
out=dict(status='PASS',kind='static-analysis validation, not runtime testing',checks_count=len(checks),checks=checks,remote_heads=heads,head_checked_at_utc=datetime.datetime.now(datetime.timezone.utc).isoformat(),head_checked_at_pst=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=-8))).isoformat(),input_sha256=files)
json.dump(out,open(B/'validation.json','w'),indent=2)
print('PASS',len(checks),'static integrity checks;517=75+267+0+167+8;73 baseline separately;21 unknowns resolved')
