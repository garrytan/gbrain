import json,collections,subprocess,re
root='/var/tmp/r18/inv/out/'
a=json.load(open(root+'nonops-own.json'))
for r in a:
 p,n=r['path'],r['line']
 if r['cluster']=='local-maintenance-only':
  r['class']='READ-VISIBILITY-OPEN';r['reason']='Raw reader/diagnostic gate in a local repair plan: '+r['reason']+' Classification records the remaining raw read policy, not a currently reachable --as exposure.'
  r['planned_helper']='effective reader policy from appliesHiddenCitationPolicy / readsAsRemoteCaller in repair plan/refusal projection; keep repair writes local'
 if p=='src/core/repair/fences.ts' and n==419:
  r['class']='READ-VISIBILITY-OPEN';r['reason']='loadFenceSource passes raw remote to ownerRefusal, deciding whether stored owner/worktree host paths appear in an apply error. Actual repair CLI and local remediation reject --as, so this is a latent raw read-detail gate, not a current reachable preview exposure. Repair mutation authority stays local.';r['planned_helper']='separate effective reader policy in ownerRefusal/loadFenceSource'
 if p=='src/core/cycle/phases/consolidate.ts' and n==212:
  r['class']='READ-VISIBILITY-OPEN';r['reason']+=' Still a raw READ policy despite current preview-unreachability; not a write-authority gate.';r['planned_helper']='appliesHiddenCitationPolicy / worldOnlyFacts for dry-run fact-text projection only'
 if p=='src/core/guests/promote.ts' and n==51:
  r['class']='READ-VISIBILITY-OPEN';r['reason']+=' Retain as a latent raw read-scope policy rather than claiming it has been converted; no current preview exposure.';r['planned_helper']='federatedSearchScope under appliesHiddenCitationPolicy, separate from promotion authority'
 if p=='src/core/code-graph-readiness.ts':
  r['reason']+=' At pinned HEAD finalizeCodeIntelOperation now refuses preview/remote reads through codeReadRefusal (f8b9d06e05), and code intel CLI hints are hidden; this is a latent raw read guard, not a demonstrated user-reachable --as leak.'
 if p=='src/core/facts/purge.ts':
  r['reason']+=' Reachability qualification: purge_fact has cliHints.hidden:true (ops/purge.ts:46); the real forget --purge command is CLI-only and rejects --as. The OPEN label records the handler/helper raw read policy, not a current supported CLI exploit.'
 if p=='src/core/notifier/status.ts':
  r['reason']='Raw opts.remote controls resident/recorded PID, host_id, trace_path and drain-holder detail. The only operation-adjacent caller, doctor commit-notifier, derives an effective remote from ctx.sourceIds!==undefined; direct sync/trigger callers omit it on CLI-only paths that reject --as. No reachable raw-false preview caller was found; retain OPEN for the helper\'s latent raw read-detail guard, not a claimed current leak.'
json.dump(a,open(root+'nonops-own.json','w'),indent=2)
files=['nonops-own.json','nonops-persistence.json','nonops-doctor-rust.json','nonops-read-builders.json','nonops-shared-enrich.json']
allrows=sum((json.load(open(root+f)) for f in files),[])
# Keep initial pinned input keys; lead remaps two comment/layout-shifted files to final HEAD.
source=json.load(open(root+'head-sites.json'))
def selected(r):
 p=r['path'];return not (p.startswith(('src/core/ops/','src/core/verbs/')) or p in ('src/core/verbs.ts','src/mcp/dispatch.ts'))
inputs=[r for r in source if selected(r)]
key=lambda r:(r['path'],r['line'])
cnt=collections.Counter(map(key,allrows));assert all(v==1 for v in cnt.values()),cnt
assert set(cnt)==set(map(key,inputs)),(set(cnt)-set(map(key,inputs)),set(map(key,inputs))-set(cnt))
assert len(allrows)==len(inputs)==531
bykey={key(r):r for r in allrows}
units=json.load(open(root+'head-units.json'))
# Recover pinned AST unit for two files with comment/layout-only line drift.
for inp in inputs:
 r=bykey[key(inp)]
 if r['path'] not in ['src/core/search/private-visibility.ts','src/core/search/evidence-delivery.ts']:
  r['unit']=units.get(f"{r['path']}:{r['line']}",r['unit'])
# Reachability corrections learned from the actual CLI manifest, without erasing latent read guards.
for p in ['src/core/persistence/page-purge.ts']:
 for r in allrows:
  if r['path']==p and r['class']=='READ-VISIBILITY-OPEN':
   r['reason']+=' Reachability: list_page_purges/unpurge_page have hidden CLI hints (ops/purge.ts), and the pages command is CLI-only, so supported --as CLI cannot currently reach these handlers; this is a latent raw read-policy gap.'
for r in allrows:
 assert set(r)=={'path','line','unit','class','reason','cluster','planned_helper'},r
 assert isinstance(r['line'],int)
 for k in ['path','unit','class','reason','cluster']:assert isinstance(r[k],str) and r[k].strip(),r
 assert r['class'] in {'READ-VISIBILITY-CONVERTED','READ-VISIBILITY-HELPER','READ-VISIBILITY-OPEN','RV-DISPATCH','WRITE-TRUST','TRANSPORT/NOT-READ'},r
 if r['class']=='READ-VISIBILITY-OPEN':assert r['planned_helper'],r
 if r['class']=='READ-VISIBILITY-CONVERTED':assert re.search(r'\b[0-9a-f]{10,40}\b',r['reason']) and 'test/' in r['reason'],r
# Verify source inventory really aligns to requested commit; no tests executed.
pins={}
for r in inputs:
 p=r['path']
 if p not in pins:pins[p]=subprocess.check_output(['git','show','c195595778:'+p]).decode().splitlines()
 assert pins[p][r['line']-1].strip()==r['code'].strip(),r
ordered=[bykey[key(r)] for r in inputs]
json.dump(ordered,open(root+'nonops-classified.json','w'),indent=2)
print('Validated',len(ordered),'one-to-one input records; all pinned source lines match')
print(json.dumps(collections.Counter(r['class'] for r in ordered),indent=2))
supp=json.load(open(root+'nonops-skill-catalog.json'));assert len(supp)==7
assert {r['line'] for r in supp}=={192,216,218,317,360,605,613}
print('Supplemental catalog:',len(supp),dict(collections.Counter(r['class'] for r in supp)))
