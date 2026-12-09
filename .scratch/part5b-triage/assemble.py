import csv,json,re,math,pathlib,collections,hashlib
B=pathlib.Path(__file__).parent
HEAD='51fe4d369b51d9c2c51132bb19cc2054925260bb'; MASTER='8c0b5c12a9f811c8eca1035b396b59d9e6ef72b2'; ORIGINAL='b8820dcf10524cd0e27a5f38de3e4b07009617f4'; MANIFEST='54af70ae424efb8de39f5063366a53c78c2689d4'
rows=sum([json.load(open(B/(k+'-result.json'))) for k in ['read','local','access','workflow']],[])
old={r['member']:r for r in csv.DictReader(open(B/'input/stops.tsv'),delimiter='\t')}
unknown={r['member'] for r in csv.DictReader(open(B/'input/unknown.tsv'),delimiter='\t')}
measured=json.load(open(B/'measured-original-symbols.json')); pins=json.load(open(B/'exact-stop-recheck.json')); atoms=json.load(open(B/'manifest-member-atoms.json'))
assert len(rows)==590 and len({r['member'] for r in rows})==590 and {r['member'] for r in rows}==old.keys()
assert all(r['class'] in 'ABCD' and isinstance(r['c1'],bool) for r in rows)
# Explicit capability assignment, split C1 before all optional personal work.
def group(r):
 s=r['slice']; n=r['member']
 if r['class']=='B':return '5b-15'
 if r['class']!='A':return 'DEFER' if r['class']=='C' else 'NONE'
 if r['c1']:
  if s.startswith('L01'):return '5b-01'
  if s.startswith('L05') or n in {'maxFenceRowNum','readStoredPageTier'}:return '5b-02'
  if s.startswith(('L07','L12')) or n=='admitJob':return '5b-03'
  if s.startswith(('R2','R3','L02')) or n=='hasGuestSource':return '5b-04'
  if s.startswith(('R4','R5')) or n in {'listFenceRowTrust','listOwnerTierFacts'}:return '5b-05'
  return '5b-06'
 if s.startswith(('L03','R1','W01','W06')) or s in {'R9-repair-and-doctor-pages'} or s.startswith('access-doctor') or s in {'access-access-setup','access-access-policy','access-synopsis-tier'} or n=='hasSynopsisFrontmatterOverride':return '5b-07'
 if s.startswith(('L04','L06','R8','W02')) or s=='access-projection-rebuild':return '5b-08'
 if s.startswith(('W05','W12')) or s=='access-dream-cycle' or n in {'countUnconsolidatedFactsBySource','isCalibrationProfileUnchanged'}:return '5b-09'
 if s.startswith(('W07','W11','W10')) or n in {'insertConfigIfAbsent','readGenerationPageRows'}:return '5b-10'
 if s.startswith(('L07','L12','R7','W04','W08')) or s in {'access-sources','access-sync-status-reads','access-write-guards','access-write-misc','access-writer-status'}:return '5b-11'
 if s.startswith(('L09','R14','R15','R16','W13','W14')) or s in {'access-session-state','access-admin-reads','access-reflex-reads','access-telemetry','access-entity-identities','access-entity-reads'}:return '5b-12'
 if s.startswith('L18') or s=='access-slug-spelling-repair' or s.startswith('R6'):return '5b-13'
 return '5b-14'
for r in rows:
 r['capability_group']=r['slice'];r['slice']=group(r);r['universe']='remaining517' if old[r['member']]['verdict']=='neither-gap' else 'baseline73'
 assert (r['universe']=='baseline73')==(r['class']=='B'),r['member']
 r['manifest_slices']=old[r['member']]['manifest5.x'];r['previous_unknown']=r['member'] in unknown
# Whole evidence is retained in TSV JSON cells. Human index extracts primary command and raw/refusal citations.
def command(r):
 overrides=json.load(open(B/'workflow-commands.json')) if (B/'workflow-commands.json').exists() else {}
 if r['member'] in overrides:return overrides[r['member']]
 e=r['evidence']
 if isinstance(e,list):
  z=[q.get('route','') for q in e if isinstance(q,dict) and q.get('kind') in ('entrypoint','entry_point')]
  z += [q.split('entry/scope: ',1)[1] for q in e if isinstance(q,str) and 'entry/scope: ' in q]
  return ' ; '.join(z) or r['owner']
 return e.get('entry',{}).get('entry_point',r['owner'])
def cites(r):
 e=r['evidence'];out=[]
 if isinstance(e,dict):
  for q in e.get('current_callers',[]):out.append(q['path']+':'+str(q['line'])+((' '+q['snippet']) if q.get('snippet') else '') )
 else:
  for q in e:
   if isinstance(q,str):
    if 'master8c0b5c' in q and ('executeRaw' in q or 'caller ' in q):out.append(q)
   elif q.get('kind') in ('current_raw_or_equivalent_line','equivalent_product_caller','current_equivalent_caller','raw_equivalent_or_branch','original-only-private-declaration'):
    for z in q.get('raw',[]):out.append(z['path']+':'+str(z['line'])+' '+z.get('text',''))
    if q.get('path'):out.append(q['path']+':'+str(q['line'])+' '+q.get('code',''))
 return ' ; '.join(dict.fromkeys(out))
for r in rows:r['command']=command(r);r['file_line']=cites(r)
# Source estimate: measured original symbol unions, not final diff nor test LOC.
def union_spans(rs):
 d=collections.defaultdict(set)
 for r in rs:
  for f in measured.get(r['member'],[]):
   if f['path'].startswith(('src/','rust/')) and '/tests/' not in f['path']:
    d[f['path']].update(range(f['line'],f['end']+1))
 return sum(map(len,d.values())),{k:len(v) for k,v in sorted(d.items())}
labels={
'5b-01':('Fresh setup and embedding identity','none (Part5 + current master base)','Fresh homes; init defaults/explicit flags; model-width and identity preservation; empty versus populated vector catalog; repeat init without config edits.'),
'5b-02':('Remember publication and effect completion','5b-01; Part6 journal/transaction primitives where still absent','Remember existing/new entity; monotonic fence numbers; consumer renew/expiry; effect recovery/claim/retry/park/settle; rollback and once-only embedding; no orphan receipt.'),
'5b-03':('Named sync and import source routing','5b-01, 5b-02','Two sources including identical slugs; fresh import plus incremental named sync; file claim/quarantine; reason tombstones; notifier host markers; >100-file deferred admission; receipts and no dropped work.'),
'5b-04':('Get and search delivery readiness','5b-01','Get inline/window/body-none; decomposed/case slug spelling; pending/held readiness; last-retrieved counter; frozen result order; exact snippet rescans; non-guest output must not gain attribution.'),
'5b-05':('Recall evidence, identity and fact eligibility','5b-02, 5b-04; Part6 access-control for remote MCP','Relational/date evidence populated rows; title/seed selection; private/world fence eligibility; exact identity collisions; temporal links; remote owner-tier quotation must not disappear.'),
'5b-06':('Segmented and code import closure','5b-02, 5b-03, 5b-04','Large segmented import with generation locks; staging/claim/renew/release; purge-withdrawal overlay; stale segment retirement; chunk input hash; code import rewrites edges without stale duplicates.'),
'5b-07':('Doctor and local state diagnostics','all C1 slices 5b-01–06','Populated source/chunk counts, drift, owner/provenance, archive/index/revision/label states, parked effects, budgets, orphan aliases; exact status/messages and no error-to-zero/unknown masking.'),
'5b-08':('Projection, embedding and media recovery','5b-01–06; journal transactions','Populated queued/rebuild/defer/rekey/fail paths; archived incarnations; credential reseal; image vector columns; bounded windows; once-only retirement; reopen/restart recovery.'),
'5b-09':('Personal jobs and Dream lifecycle','5b-02, 5b-03, 5b-08','Queue admission/claim/lease races; stale worker and duplicate completion; fail/backoff/reclaim; Dream coalescing/children/verify epochs; populated consolidation and source windows.'),
'5b-10':('Chronicle, trust and fact-link maintenance','5b-02, 5b-05, 5b-09','Chronicle reservation/duplicate/skip/publish/revert; stable event hashes/depth; phantom fact/link movement; consolidation/take holders; trust tier/proposal transitions and rollback.'),
'5b-11':('Optional sync, migration and writer state','5b-03, 5b-08','Remove/rename/twin path sync; identity downgrade/remedy; per-source routing; Google suppression/recheck; engine-copy history; stored body/advisories; held and blocking writer states.'),
'5b-12':('Personal context, history and usage','5b-04, 5b-05','Context/session checkpoint/delta/cap/expiry; proactive brief; populated storage shelf; attribution/version history; telemetry and log retention; identity merge/unlink; optional attachment/entity/code reads.'),
'5b-13':('Schema, source and spelling maintenance','5b-01, 5b-03, 5b-04','Populated type/orphan review/retype; cache invalidation; source rename; catalog and FTS semantic equivalent; Unicode spelling variants; source isolation; no SQL dialect emulation on Rust.'),
'5b-14':('Remaining personal policy and repair reads','5b-05, 5b-07, 5b-12','Populated policy revisions/credential bindings; privacy visibility; secret summaries/backups with dummy secrets only; withdrawal dates/chunks; labels; per-member source isolation and refusal preservation.'),
'5b-15':('Existing named-loss coverage and pins','retain alongside owning slices; never remove a C1 stop before implementation','All 73 existing named losses: populate SQL arms, compare PGLite/Postgres, assert exact Rust code/reason/member/outcome and unchanged store; pin every route including parameterized loop; generator-owned stop catalog, no threshold/pin weakening.')}
slices=[]
for sid,(label,deps,tests) in labels.items():
 rs=[r for r in rows if r['slice']==sid];n,paths=union_spans(rs)
 # Count measured code first, allow three times symbol spans plus caller/wiring allowance. Native already inherited is reported separately at build time.
 est=0 if sid=='5b-15' else int(math.ceil((3*n+1500)/100)*100)
 assert est<=15000,(sid,n,est)
 slices.append(dict(id=sid,label=label,members=len(rs),A=sum(r['class']=='A' for r in rs),B=sum(r['class']=='B' for r in rs),c1=sum(r['class']=='A' and r['c1'] for r in rs),measured_original_symbol_lines=n,estimated_source_lines=est,dependencies=deps,parity=tests,source_paths=paths))
remaining=[r for r in rows if r['universe']=='remaining517'];counts=collections.Counter(r['class'] for r in remaining)
assert len(remaining)==517 and sum(counts.values())==517 and counts['B']==0
summary=dict(part5=HEAD,master=MASTER,original=ORIGINAL,manifest=MANIFEST,total590=len(rows),remaining517=len(remaining),counts=dict(counts),A_C1_true=sum(r['class']=='A' and r['c1'] for r in remaining),A_C1_false=sum(r['class']=='A' and not r['c1'] for r in remaining),existing_named_baseline73=73,previous_unknown_resolved=len(unknown),unclassified=0,carried=0,slices=slices)
json.dump(summary,open(B/'summary.json','w'),indent=2)
json.dump(rows,open(B/'classified-evidence.json','w'),indent=2)
fields=['member','class','C1','universe','command','file_line','slice','capability_group','owner','manifest_slices','previous_unknown','rationale','evidence','exact_stop_pins','manifest_atoms','measured_original_spans']
with open(B/'part5b-triage.tsv','w') as f:
 w=csv.DictWriter(f,fieldnames=fields,delimiter='\t');w.writeheader()
 for r in sorted(rows,key=lambda r:(r['universe']!='remaining517',r['slice'],not r['c1'],r['member'])):
  w.writerow(dict(member=r['member'],**{'class':r['class']},C1=str(r['c1']).lower() if r['class']=='A' else 'n/a',universe=r['universe'],command=r['command'],file_line=r['file_line'],slice=r['slice'],capability_group=r['capability_group'],owner=r['owner'],manifest_slices=r['manifest_slices'],previous_unknown=str(r['previous_unknown']).lower(),rationale=r['rationale'],evidence=json.dumps(r['evidence'],separators=(',',':')),exact_stop_pins=json.dumps(pins['pins'].get(r['member'],[])),manifest_atoms=json.dumps(atoms[r['member']],separators=(',',':')),measured_original_spans=json.dumps(measured.get(r['member'],[]),separators=(',',':'))))
print(json.dumps({k:v for k,v in summary.items() if k!='slices'},indent=2))
for s in slices:print(s['id'],s['members'],s['c1'],s['measured_original_symbol_lines'],s['estimated_source_lines'])
