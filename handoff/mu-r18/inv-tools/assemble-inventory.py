import json,pathlib,collections,subprocess,re,difflib
R=pathlib.Path('/code/garrytan/gbrain'); O=pathlib.Path('/var/tmp/r18/inv/out')
def load(n):return json.loads((O/n).read_text())
allraw=load('ops-classified.json')+load('nonops-classified.json')+load('dispatch-classified.json')
initial=load('head-sites.json'); initkeys={(x['path'],x['line']) for x in initial}
assert len(allraw)==len(initial)==889
assert collections.Counter((x['path'],x['line']) for x in allraw)==collections.Counter(initkeys)
# Only layout/comment changes since the source head supplied to all classifiers.
line_remap={('src/core/search/evidence-delivery.ts',1715):1714,('src/core/search/private-visibility.ts',433):428,('src/core/search/private-visibility.ts',547):541,('src/core/search/private-visibility.ts',1499):1493}
rows=[]
for raw in allraw:
 x=raw.copy();k=(x['path'],x['line'])
 if k==('src/core/search/private-visibility.ts',430):continue
 x['line']=line_remap.get(k,x['line'])
 for old,new in [('private-visibility.ts:432-434','private-visibility.ts:428'),('private-visibility.ts:545-547','private-visibility.ts:539-541'),('private-visibility.ts:433','private-visibility.ts:428'),('private-visibility.ts:547','private-visibility.ts:541'),('link-temporal.ts:339','link-temporal.ts:338')]:x['reason']=x['reason'].replace(old,new)
 rows.append(x)
rows+=load('nonops-skill-catalog.json')
assert len(rows)==895
actual=subprocess.check_output(['rg','-a','-n',r'ctx\??\.remote|\bremote\s*[!=]==|isRemoteCaller\(','src'],cwd=R,text=True)
actualkeys={(p,int(n)) for p,n,c in (s.split(':',2) for s in actual.splitlines())}
assert {(x['path'],x['line']) for x in rows}==actualkeys
# A raw read guard behind a proven closed entry route is not a CURRENT --as leak.
# Preserve the proof and future cleanup helper, but do not inflate current OPEN counts.
blocked_clusters={'local-maintenance-only','repair-write','doctor-local-only-read-guards','local-cycle-preview','calibration-cold-start-detail','capacity-notice-scope','rust-whole-handler','rust-member-registry','purge-ledger-read'}
blocked_keys={('src/core/lean-meta.ts',299),('src/core/cycle/calibration-profile.ts',360)}
blocked=[]
for x in rows:
 if x['class']=='READ-VISIBILITY-OPEN' and (x.get('cluster') in blocked_clusters or (x['path'],x['line']) in blocked_keys):
  blocked.append(x.copy());x['class']='TRANSPORT/NOT-READ';x['reason']='Not a current --as read: '+x['reason'].replace('Keep it OPEN in the raw READ inventory, not TRANSPORT/NOT-READ; no current preview leak claimed. ','').replace('Keep this latent raw READ guard OPEN, not transport, without claiming current exposure. ','').replace('Still a raw READ policy despite current preview-unreachability; not a write-authority gate.','Only a local caller reaches this read policy; no supported preview entry.').replace('Retain OPEN for the raw read policy.','No supported preview entry reaches this read policy.').replace('the raw read guard remains OPEN if reused, not converted.','the raw read guard needs policy cleanup before any preview reuse.').replace('the raw READ inventory','local-only cleanup inventory')
# Final source-verified overrides distinguish supported CLI reads from latent handler-only policy.
for x in rows:
 override=load('final-overrides.json').get(x['path']+':'+str(x['line']))
 if override: x.update(override)
 if x['class']=='TRANSPORT/NOT-READ' and x['reason'].startswith('Not a current --as read:'):
  x['structural_read']=True
  x['reason']=re.sub(r'Keep this latent raw READ guard OPEN, not transport, without claiming current exposure\.?', 'Retain this raw reader guard as local-only cleanup before preview reuse.', x['reason'])
  x['reason']=re.sub(r'Keep it OPEN[^.]*\.', 'Retain this raw reader guard as local-only cleanup before preview reuse.', x['reason'])
  x['reason']=x['reason'].replace('Retain OPEN for the helper\'s latent raw read-detail guard, not a claimed current leak.', 'No current preview entry reaches it.')

# Baseline classifies raw occurrences, BEFORE overlaying a mixed converted decision on a line.
baseline_source={ (x['path'],x['line']):x.copy() for x in rows }
conv=load('converted-classified.json')
for x in conv:
 key=(x['path'],x['line']);existing=next((r for r in rows if (r['path'],r['line'])==key),None)
 if existing:
  existing['class']='READ-VISIBILITY-CONVERTED';existing['reason']=x['reason']+' Remaining textual raw flag on this line: '+existing['reason'];existing['fix_commit']=x.get('fix_commit');existing['red_test']=x.get('red_test')
 else: rows.append(x)
# Distinct converted remote marker implementation already appears in regex list.
# Every row is a site/decision, not a count of substring occurrences.
rows.sort(key=lambda x:(x['path'],x['line']))
assert len(rows)==len({(x['path'],x['line']) for x in rows})
classes=['READ-VISIBILITY-CONVERTED','READ-VISIBILITY-HELPER','READ-VISIBILITY-OPEN','RV-DISPATCH','WRITE-TRUST','TRANSPORT/NOT-READ']
assert set(x['class'] for x in rows)<=set(classes)
# group every open row under a manageable handoff cluster, preserving original micro-cluster.
def cluster(x):
 p=x['path'];c=x.get('cluster','')
 if p=='src/core/ops/context.ts' or c in {'scope-source-recall','empty-read-policy'}:return 'Source-scope ladder / reader admission'
 if '/doctor/' in p or '/advisor/' in p or c=='notifier-detail':return 'Doctor/advisor host detail'
 if '/shared-skills/' in p or p=='src/core/skill-catalog.ts' or '/skillopt/' in p or p.endswith('/ops/request-tools.ts'):return 'Shared-skills policy/catalog/tool envelope'
 if 'household' in p:return 'Household and at-risk'
 if 'enrichment' in p:return 'Enrichment service'
 if '/persistence/' in p or '/facts/purge' in p or c in {'write-placement-reply','withdrawal-refusal-read','guest-attribution','guest-promotion'}:return 'Memory/page mutations and reply text'
 if '/rules/correct' in p or '/questions/' in p:return 'Rules/correct/questions receipts'
 if p.endswith('/ops/propose.ts') or p.endswith('/ops/policy.ts') or '/ledger/' in p:return 'Propose/policy/action ledger'
 if p.endswith('/ops/takes.ts'):return 'Takes'
 if 'known-names' in p:return 'Known-names remaining'
 if '/loops' in p:return 'Loops remaining'
 if 'lean-meta' in p or 'meta-hook' in p or 'output-redaction' in p:return 'Lean metadata/hot memory/output projection'
 if 'transcript' in p:return 'Transcripts / host-only reads'
 if '/ops/jobs' in p or '/minions/' in p:return 'Jobs and host diagnostics'
 if '/rust-engine/' in p or c=='ambient-read-mark':return 'Rust owner read marks and served policy'
 if 'calibration' in p or 'owner-holder' in p:return 'Calibration owner holders'
 if '/learning/' in p or p.endswith('/ops/learned.ts'):return 'Learned decision replies'
 if 'onboarding' in p:return 'Onboarding host status'
 if 'code-' in p:return 'Code reads / readiness'
 if 'memory-settings' in p:return 'Memory settings instruction/read projections'
 if p.endswith('/ops/image.ts'):return 'Image-search host filesystem inputs'
 if p.endswith('/ops/chronicle.ts'):return 'Chronicle and ontology replies'
 if p.endswith('/ops/links.ts'):return 'Graph and relationship context'
 if p.endswith('/ops/pages.ts'):return 'Page/fetch read projections'
 if p.endswith('/ops/sources.ts'):return 'Caller identity and readiness'
 if p.endswith('/ops/facts.ts'):return 'Delta session namespace'
 if p.endswith('/ops/persistence.ts'):return 'Write receipts and conflict reads'
 if p.endswith('/ops/valid-time-read.ts'):return 'Historical-read repair detail'
 if p.endswith('/verbs/entity-source.ts') or p.endswith('/ops/known-as-of.ts'):return 'Entity and historical-source resolution'
 return 'Other reader projections'
openrows=[x for x in rows if x['class']=='READ-VISIBILITY-OPEN']
for x in openrows:x['handoff_cluster']=cluster(x)
# A few classifier sites are guarded in the same handler rather than leaking. Record qualification verbatim.
# Baseline requires structural OPEN for every remaining raw read policy, including safe helper forwarding.
hits=load('baseline-hits.json');byunit=collections.defaultdict(list)
for hit in hits:
 key=(hit['path'],hit['line']);assert key in baseline_source,(key,hit)
 byunit[(hit['path'],hit['unit'])].append(baseline_source[key])
base=(R/'scripts/remote-flag-reads-baseline.tsv').read_text().splitlines();lines=[];bclasses=collections.Counter();weights=collections.Counter();bnotes={}
for ln in base:
 if not ln or ln.startswith('#'):lines.append(ln);continue
 p,u,n,_,_=ln.split('\t'); rr=byunit[(p,u)];assert len(rr)==int(n),((p,u),len(rr),n)
 read=[x for x in rr if x['class'].startswith('READ-VISIBILITY') or x['class']=='RV-DISPATCH']
 # Reclassified fully blocked read policy is OPEN on the structural allowlist, not an active leak.
 localread=[x for x in rr if x.get('structural_read') or x['reason'].startswith('Not a current --as read:')]
 if read or localread:
  cls='OPEN';openx=next((x for x in rr if x['class']=='READ-VISIBILITY-OPEN'),None)
  helper=(openx or next(iter(read or localread))).get('planned_helper')
  # Keep the helper intact rather than truncating a long prose instruction.
  if any('ledgerReader' in x['reason'] or 'ledgerReader' in (x.get('planned_helper') or '') for x in rr):
   note='Use ledgerReader(appliesHiddenCitationPolicy(ctx), ctx) for reads; keep local writer authority'
  elif any('readHolders' in x['reason'] for x in rr):
   note='Use readHolders(ctx) with effective member read policy; remove raw flag forwarding'
  elif any('worldOnlyFacts' in x['reason'] for x in rr):
   note='Use worldOnlyFacts/appliesHiddenCitationPolicy(ctx) for reader policy; retain local write trust'
  elif any('resolveExcludePrivatePages' in x['reason'] for x in rr):
   note='Use resolveExcludePrivatePages/readPolicyOpts with effective member policy; remove raw flag forwarding'
  elif any('source' in x['reason'].lower() or 'scope' in x['reason'].lower() for x in rr):
   note='Use readerSourceScope(ctx)/readPolicyOpts for member reads; keep local writer authority'
  else:
   note='Use appliesHiddenCitationPolicy(ctx)/readPolicyOpts for read projection; keep local writer authority'
  if not openx and not localread:
   note='Helper covers --as; use appliesHiddenCitationPolicy(ctx)/readPolicyOpts instead of raw read-flag forwarding'
  elif localread and not openx:
   note='Use appliesHiddenCitationPolicy(ctx)/readPolicyOpts for raw reader policy; entry currently blocked or safe'
 elif any(x['class']=='WRITE-TRUST' for x in rr):
  cls='WRITE-TRUST';note='Local mutation admission, writer authority or routing; preserve local --as write trust'
 else:
  cls='TRANSPORT'
  reason=' '.join(x['reason'] for x in rr)
  if any(k in reason.lower() for k in ['volume','budget','cap ','bytes','paging','limit']):note='Transport/result-size or paging cap on already-eligible rows; not read authorization'
  elif any(k in reason.lower() for k in ['comment','documentation','type-only','interface']):note='Documentation/type occurrence or transport metadata; no read visibility decision'
  else:note='Transport, fixed guidance, notices or non-read metadata; no reader authorization change'
 note=note.replace('\t',' ').replace('\n',' ')
 if len(note)>120:note=note[:117].rstrip()+'...'
 assert len(note)<=120 and ('TODO' not in note)
 lines.append('\t'.join([p,u,n,cls,note]));bclasses[cls]+=1;weights[cls]+=int(n);bnotes[(p,u)]=(cls,note)
(O/'classified-baseline.tsv').write_text('\n'.join(lines)+'\n')
assert sum(weights.values())==324 and sum(bclasses.values())==208
# Markdown escape keeps exact cell counts, including reasons with TS || syntax.
def esc(s):return str(s or '').replace('|','\\|').replace('\n',' ')
def ref(x):return '`'+x['path']+':'+str(x['line'])+'`'
counts=collections.Counter(x['class'] for x in rows);rawcounts=collections.Counter(x['class'] for x in rows if (x['path'],x['line']) in actualkeys)
head=subprocess.check_output(['git','rev-parse','HEAD'],cwd=R,text=True).strip()
md=['# Round-18 `--as` read-policy inventory','',f'Current source head: **`{head}`**. Base: **`1878d56532`**. Supersedes inventory-r17.md.','',
'**TL;DR.** Member-aware read helpers and selected handlers were converted this round, but the remaining OPEN clusters below still need round-19 per-reader fixes. Keep local write trust: separate the returned text, errors, counts and read admission from writer authority. A member-only preview does not identify a particular credential, so token-specific scopes/grants/surfaces cannot be assumed.','',
'## Counts by class','', '| Class | All documented sites/decisions | Of these, current raw scan sites |','|---|---:|---:|']
for c in classes:md.append(f'| {c} | {counts[c]} | {rawcounts[c]} |')
md +=[f'| **Total** | **{len(rows)}** | **{len(actualkeys)}** |','',
f'Baseline: **208 unit rows / 324 textual occurrences**; '+', '.join(f'**{c}: {bclasses[c]} rows / {weights[c]} occurrences**' for c in ['OPEN','WRITE-TRUST','TRANSPORT'])+'.','',
'## Scope, counting and verification','',
'- Exact requested sweep at the final HEAD, run from `/code/garrytan/gbrain`:','',
'  ```sh',r'  rg -n "ctx\??\.remote|\bremote\s*[!=]==|isRemoteCaller\(" src','  ```','',
'  It returns **888 matching source lines**. No file glob, helper-only filter or ops-only restriction was applied. A line is one site even when it contains two matching occurrences; comments/types/non-caller names are explicitly classified, not silently deleted.','',
'- Supplemental safety sweep: the same command with `-a` returns **895 lines**. It adds seven matches in `src/core/skill-catalog.ts`, which has a pre-existing NUL byte and is skipped as binary by ordinary `rg`. Those seven are included in the complete table. The generated schema mirror is counted as a non-read regex hit, not code-reviewed.','',
'- The supplied base sweep had 828 rows. Applying the literal pattern to the base source yields 942 lines, including 114 omitted from the old TSV; therefore its row count was not treated as a completeness proof. Source context and callers, not inherited labels, determined each current classification.','',
'- The checkout advanced externally from `c195595778ab42c04fc3a19ec0b55af9713adbc0` to the head above during this read-only audit. The later changes were generated plugin minifier output, test-lane registration and comment/layout cleanup. All raw rows were reconciled against the final scan; shifted private-visibility/evidence-delivery references were updated. No reviewer edited, committed or switched the repository.','',
'- CONVERTED includes the replacement decisions whose original `ctx.remote`/`isRemoteCaller()` line is gone, plus the new core-source floor and preview opener; these are additional current HEAD references, not fabricated raw matches. A mixed line can be CONVERTED overall while its remaining raw occurrence is a transport cap or an aware helper input; its reason says which.','',
'- OPEN means a remaining read-policy difference on a supported preview-relevant handler/helper path, including narrower results or different quote/error projection. It does not mean every row is an independent exploit. Proven hidden/no-cli/CLI-only routes and outer-refused helper reads are NOT-READ for this current CLI audit; their raw read-policy debt is explained and remains structural baseline OPEN where applicable. Auth-bearing in-process preview cases are not represented as native CLI exposures.','',
'- Baseline OPEN has the broader structural meaning required by the ratchet: **every remaining raw read-visibility occurrence**, including an already-safe HELPER input or a blocked raw read branch, is OPEN pending explicit helper/policy cleanup. Thus baseline OPEN is not a count of active leaks. WRITE-TRUST wins only for units with no read-visibility occurrence. Headers, row order, path/unit/count columns and the ceiling are byte-preserved.','',
'- Evidence: source/diff/caller inspection and artifact reconciliation only. Red regression files and red commits were verified as committed inputs; **no tests, builds or live checks were run**, so no fail-first execution or green result is claimed. No machine was started; **0 VMs left**.','',
'## Round-19 OPEN handoff by cluster','',
'Every OPEN site is listed below with the planned read-only helper/fix. This is not a central-dispatch migration; writes remain local.','',
'| Cluster | OPEN sites | Planned helper/fix |','|---|---:|---|']
bycluster=collections.defaultdict(list)
for x in openrows:bycluster[x['handoff_cluster']].append(x)
for c,rr in sorted(bycluster.items()):
 helpers=list(dict.fromkeys((x.get('planned_helper') or 'appliesHiddenCitationPolicy(ctx) / explicit reader policy') for x in rr));
 # Human summary plus exact per-site helper table follows.
 md.append('| '+esc(c)+f' | {len(rr)} | '+esc('; '.join(helpers[:3]))+(' ; exact site-specific continuation below' if len(helpers)>3 else '')+' |')
for c,rr in sorted(bycluster.items()):
 md+=['',f'### {c}','', '| HEAD site | Operation/function | Why preview differs | Planned helper/fix |','|---|---|---|---|']
 for x in rr:md.append('| '+ref(x)+' | '+esc(x['unit'])+' | '+esc(x['reason'])+' | '+esc(x.get('planned_helper') or 'appliesHiddenCitationPolicy(ctx) / explicit reader policy')+' |')
md+=['','## Latent raw read-policy cleanup (not current CLI exposures)','',
'The following sites are blocked, redundant or safe on the actual native preview path. They are not added to the current OPEN handoff count. Their rows in the complete table state the blocking code and the policy helper needed before reuse. The ratchet baseline still calls every retained raw read-policy occurrence OPEN, including this debt.','',
'| Family | Raw sites |','|---|---:|']
latent=collections.defaultdict(list)
for x in rows:
 if x['class']=='TRANSPORT/NOT-READ' and (x.get('structural_read') or x['reason'].startswith('Not a current --as read:')):
  latent[x['path']].append(x['line'])
for p,nn in sorted(latent.items()):md.append('| `'+p+'` | '+', '.join(map(str,nn))+' |')
md+=['','## Round-18 converted decisions','',
'Each row names a current HEAD replacement/guard, fix commit and committed red regression file. This section includes replacements no longer discoverable by the original raw-flag pattern.','',
'| HEAD site | Operation/function | Class | Change and provenance |','|---|---|---|---|']
for x in rows:
 if x['class']=='READ-VISIBILITY-CONVERTED':md.append('| '+ref(x)+' | '+esc(x['unit'])+' | '+x['class']+' | '+esc(x['reason'])+' |')
md+=['','## Confirmed adjacent regression in this round','',
'**P1 — Restore the entity-card options swallowed by an inline comment.** `src/core/verbs.ts:320` (fix commit `f69483209d`) places `// a --as preview builds the member\'s card` before `surfaceCeiling: ctx.surfaceCeiling, sources: walk.sources, variants: p.variants !== false` on the same line. All three former options are now commented out. `buildEntityCard` falls back to `[sourceId]` at `src/core/verbs/entity-card.ts:503`, so unpinned full-card lookups no longer walk federated readable sources; `variants:false` and the verbs-surface continuation marker are also lost. Restore those three live properties on their own lines, keep the read-policy conversion, and add a full-card test whose hit exists only in a second readable source plus a variants:false assertion. Source-inspected only; not execution-tested.','',
'**Latent incomplete doctor conversion:** default `run_doctor {}` uses member policy, but the `tier`/`only` branch forwards the original local context (`src/core/ops/admin.ts:211` → `src/commands/doctor/remote-tier.ts:36,42,50,54`). A direct in-process preview can still expose host/blocker/provider details. `run_doctor` has no CLI hint and `doctor` is CLI-only, so native `--as` cannot reach it today; these sites are NOT-READ for current CLI exposure, not evidence that `e12d251841` fixed the branch. Before exposing it, normalize appliesHiddenCitationPolicy at the report boundary.','']
dispatch=(O/'dispatch-section.md').read_text()
dispatch=dispatch.replace('All source references below are pinned to **`c195595778ab42c04fc3a19ec0b55af9713adbc0`**, compared with base `1878d56532`. The shared checkout advanced externally to `2ee3e8571ec9ed696ea51da17b2f0e9dfb3097fa` during inspection; the three entry files below have identical blob hashes at both heads. Pinned references to other files use the requested head\'s line numbers, not the later layout cleanup\'s numbering.','All source references below are at **`'+head+'`**, compared with base `1878d56532`. Dispatch/as-preview/main blobs are unchanged from the initial inspected `c195595778`; the later comment/layout-only helper reference was reconciled to this HEAD.')
dispatch=dispatch.replace('src/core/search/private-visibility.ts:432-434','src/core/search/private-visibility.ts:428')
dispatch=dispatch.replace('https://github.com/garrytan/gbrain/blob/c195595778ab42c04fc3a19ec0b55af9713adbc0/','https://github.com/garrytan/gbrain/blob/'+head+'/')
md+=[dispatch,'',(O/'r17-corrections.md').read_text(),'','## Complete current-state site table','',
'The table is exhaustive for the 895-line text-mode sweep and the additional converted decisions. Read reasons/entry-path qualifications with the class: a raw local-only maintenance diagnostic is not evidence of a supported `--as` leak, and a helper\'s argument named remote is not necessarily the transport flag. OPEN rows have their exact fix plan in the cluster table above.','',
'| # | HEAD file:line | Operation/function | Class | Reason |','|---:|---|---|---|---|']
for i,x in enumerate(rows,1):md.append(f'| {i} | '+ref(x)+' | '+esc(x['unit'])+' | '+x['class']+' | '+esc(x['reason'])+' |')
md+=['','## Reconciliation receipt','',
f'- Final source scan: 888 ordinary / 895 text-mode lines; complete table: {len(rows)} unique site/decision rows; additional converted references: {len(rows)-895}.',
f'- Baseline identity check: 208 rows, 324 occurrences, original header/order/path/unit/count columns preserved; every note is nonempty, at most 120 characters and tab-free.',
'- No GUESS, UNTRACED or placeholder rows. No repository edits or test execution. Source-generated files were not reviewed.',
'- Final reachability reconciliation excludes hidden/no-hint/CLI-only routes and outer-refused helpers from current OPEN counts; they remain documented as latent reader cleanup. Two inherited false positives are corrected: backlink aliases are source-keyed in SQL (`k.s = f.source_id`), and pageNotFoundError only chooses fixed guidance because the foreign-source probe already refuses --as.',
'- OPEN groups deliberately preserve local writer authority: no global remote=true, synthesized credential, branch switch or central dispatch routing is proposed.','']
(O/'inventory-r18.md').write_text('\n'.join(md))
(O/'inventory-classified-final.json').write_text(json.dumps(rows,indent=2)+'\n')
(O/'counts.json').write_text(json.dumps({'head':head,'inventory':counts,'raw_inventory':rawcounts,'baseline_rows':bclasses,'baseline_occurrences':weights,'total':len(rows),'raw_total':895,'blocked_rows':sum(x['class']=='TRANSPORT/NOT-READ' and (x.get('structural_read') or x['reason'].startswith('Not a current --as read:')) for x in rows)},indent=2)+'\n')
print(json.dumps({'head':head,'inventory':counts,'baseline_rows':bclasses,'baseline_occurrences':weights,'total':len(rows),'raw_total':895,'blocked_rows':sum(x['class']=='TRANSPORT/NOT-READ' and (x.get('structural_read') or x['reason'].startswith('Not a current --as read:')) for x in rows)},indent=2))
