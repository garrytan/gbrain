#!/usr/bin/env python3
import json
from pathlib import Path
from datetime import datetime, timezone

art = Path('/code/.generated_artifacts')
old = json.loads((art/'part7-sqlpin-census.json').read_text())
run = json.loads(Path('/var/tmp/sqlpin-rule-refresh/results.json').read_text())
handoff = '/code/.plans/part7-preserved-evidence/rule-refresh-execution'
refs = list(run['refs'])
short = {r: r.replace('vorflux/', '').replace('-facts','').replace('-repair','').replace('-purge','') for r in refs}

# Exact residuals were reclassified by the accepted Rule 2 map; this compact
# group table remains linked to the full exact owner-source evidence.
held_groups = [
 {'group':'A1 / B2–B4','count':4,'suite':'test/engine-sql-caller-raw-sql-pins.test.ts','cases':'listLinkPageMetadataForSlugs; readChronicleBackfillBatch (default, sources-since, source)','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'test/engine-sql-caller-raw-sql-pins.test.ts:4086–4091, 4124–4152','reason':'Exact master-aligned production now passes independent Rule 1 pins; broad prerequisite fixture remains old.'},
 {'group':'C','count':1,'suite':'test/engine-sql-caller-raw-sql-pins.test.ts','cases':'listExpiringOriginPages/default','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'src/core/engine-sql/retention-purge.ts:101–108','reason':'Prerequisite trace retains old JIT probe; current master retains bounded timeout without that probe.'},
 {'group':'N','count':2,'suite':'test/engine-sql-dynamic-pins-b.test.ts','cases':'listConnectorSources; locked listConnectorSources','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'src/core/engine-sql/repair-bookkeeping.ts:97–104','reason':'Prerequisite six-kind fixture; master adds published-works as a seventh kind.'},
 {'group':'P1','count':1,'suite':'test/engine-sql-sql-text.test.ts','cases':'classification inventory','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'test/helpers/postgres-engine-sql-cases.ts:209–217','reason':'HELD boundary: owner has 2227 keys; live 2602 includes 84 own and 291 other-part live members. No narrow safe refresh.'},
 {'group':'P2–P11','count':10,'suite':'test/engine-sql-sql-text.test.ts','cases':'pages, links, tags, timeline, sources, chunks, facts, salience, code-edges, driver facts','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'engine-sql/{pages:521–531, links:670–680, tags:14–24, timeline:182–192, sources:222–232, chunks:415–425, facts:605–615, salience:106–116, code-edges:74–84}','reason':'Owner-present SQL/driver variants match; these are prerequisite semantics, not new Part 7 defects.'},
 {'group':'I','count':4,'suite':'test/facts-rest-sites-sql-pin.test.ts','cases':'listPoolUnbackedKeys (2); listPoolEntityPairs (2)','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'src/core/engine-sql/facts-recall.ts:179–183','reason':'C collation/pair ordering is real prerequisite behavior.'},
 {'group':'H-ANN','count':5,'suite':'test/facts-rest-sites-sql-pin.test.ts','cases':'listNearestFacts (five ANN variants)','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'src/core/engine-sql/facts-recall.ts:133–147','reason':'Distance/id ANN wrapper is held; independent Rule 1 nearest projection pin passes.'},
 {'group':'L','count':2,'suite':'test/withdrawal-discovery-reads-sql-pin.test.ts','cases':'claim_keys; claim_matches','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'src/core/engine-sql/withdrawal-discovery.ts:62–68','reason':'v2 fallback/match is prerequisite-owned.'},
 {'group':'M','count':2,'suite':'test/withdrawal-discovery-reads-sql-pin.test.ts','cases':'split_fence_slots; target_pages and sample_slugs','owner':'9bf4a4971d7dbb3de785ccae00849edf57972713','fileline':'src/core/engine-sql/withdrawal-discovery.ts:53–60','reason':'C cursor/sample ordering is prerequisite-owned.'},
]
assert sum(x['count'] for x in held_groups) == 31

# The original exact-master run remains authoritative; no master rerun occurred.
master_key = 'master72d115ef232ad86ee825659ed41d651aaa8a0645'
old_master = old['originalPerRefSuiteResults'][master_key]

suite_matrix = []
for suite in run['suites']:
    row={'suite':suite,'results':{}}
    for ref in refs:
        rec=run['results'][ref][suite]
        row['results'][ref]=rec
    suite_matrix.append(row)

def cell(rec):
    if rec['status']=='ABSENT': return 'ABSENT'
    c=rec['caseCounts']
    return f"{c['pass']}/{c['fail']}/{c['error']}"

def status_counts(ref):
    vals=list(run['results'][ref].values())
    return {'passSuites':sum(x['status']=='PASS' for x in vals),'failSuites':sum(x['status']=='FAIL' for x in vals),'absentSuites':sum(x['status']=='ABSENT' for x in vals),'failingCases':sum(x.get('caseCounts',{}).get('fail',0) for x in vals)}

payload={
 'schema':'part7-sqlpin-census/rule-refresh-v1',
 'scope':'Stable-head refresh after accepted Ember ruling; no new fixes, golden edits, BASE_SQL edits, full gates, PR, CI, bot, or platform submission.',
 'execution':{
   'bun':run['bun'], 'command':'bun --no-env-file test --timeout=60000 ./<suite>',
   'outerTimeoutSeconds':300, 'method':run['method'],
   'currentExactHeads':run['refs'],
   'originalMasterBaselineReused':{'ref':master_key,'sha':'72d115ef232ad86ee825659ed41d651aaa8a0645','reason':'unchanged original baseline; not rerun in this refresh','originalSuiteResults':old_master},
   'union':{'originalSuiteCount':39,'addedRule1Suites':['test/rule1-meta-sql-pin.test.ts','test/facts-recall-master-candidate-pin.test.ts','test/facts-publication-ruling-j-sql-pin.test.ts','test/facts-publication-ruling-k-sql-pin.test.ts'],'totalStableCutSuitePaths':43},
   'preservedEvidence':{'handoffDirectory':handoff,'executionScript':handoff+'/run-sqlpin-rule-refresh.py','suiteList':handoff+'/sqlpin-39-suites.txt','results':handoff+'/results.json','logs':handoff+'/logs/'},
 },
 'summary':{'residualHeldCaseIdentities':31,'newBugCaseIdentities':0,'ownedCorrectionsPass':True,'heldGroups':len(held_groups),'perRef':{r:status_counts(r) for r in refs}},
 'suiteMatrix':suite_matrix,
 'residualHeldGroups':held_groups,
 'ownedCorrectionEvidence':{
   'rule1Meta':{'suite':'test/rule1-meta-sql-pin.test.ts','cases':4,'result':'PASS on all five cuts'},
   'rule1Recall':{'suite':'test/facts-recall-master-candidate-pin.test.ts','cases':3,'result':'PASS on all five cuts'},
   'rule1J42':{'suite':'test/facts-publication-ruling-j-sql-pin.test.ts','cases':1,'result':'ABSENT on 7.1; PASS on 7.2–7.5'},
   'rule1O43':{'suite':'test/purge-plan-sql-pin.test.ts','cases':4,'result':'PASS only on 7.3; ABSENT elsewhere. Audited 101-call plan statements, not an aggregate digest.'},
   'rule1K44':{'suite':'test/facts-publication-ruling-k-sql-pin.test.ts','cases':1,'result':'PASS only on 7.5; ABSENT elsewhere'},
   'rule3RawSqlSkip':{'suite':'test/raw-sql-skip.test.ts','result':'PASS 7/0 on all five cuts','source':'Exact restored blob 9ec14cfff05407dd82b38851de98b24302608817 from cutter input 379043be4fced323a30c0ce7b61afa1e6fd3e94a. D35 is deleted; E36 retains >=2 after the planner state read. Do not claim both original tests pass.'}
 },
 'notRun':[
   'Fresh execution on original master 72d115ef232ad86ee825659ed41d651aaa8a0645 (explicitly reused unchanged baseline).',
   'Typecheck/verify for each cut (owned by main).',
   'Full gates, Docker/Postgres/PgBouncer, Rust addon/parity, managed-Rust, cargo/full build (outside this census; no overlap).',
   'Any new fix round, golden or prerequisite BASE_SQL change, PR/CI/bot/platform Test Report.'
 ]
}
(art/'part7-sqlpin-census.json').write_text(json.dumps(payload,indent=2)+'\n')

lines=[]
lines += ['# Part 7 SQL-pin census — accepted-ruling stable-head refresh','',
'## Result','- The 43-path union (original 39 plus four Rule 1 suites) ran serially on all five stable Part 7 heads with Bun '+run['bun']+'.',
'- 31 residual failures are all `HELD` prerequisite fixtures with verified real-owner provenance; `new bugs: 0`; no `DECISION` cases remain.',
'- All owned Rule 1 corrections pass where present. Original master `72d115ef232ad86ee825659ed41d651aaa8a0645` is explicitly reused, not rerun.','',
'## Exact heads','| Ref | Exact SHA | Passing suites | Failing suites | ABSENT suites | Failing cases |','|---|---|---:|---:|---:|---:|']
for r in refs:
 c=status_counts(r); lines.append(f"| `{r}` | `{run['refs'][r]}` | {c['passSuites']} | {c['failSuites']} | {c['absentSuites']} | {c['failingCases']} |")
lines += ['', 'Counts in the matrix are `pass/fail/error`; `ABSENT` means that exact path does not exist at that ref, not a skipped test.', '', '## Per-suite case-count matrix','| Suite | 7.1 | 7.2 | 7.3 | 7.4 | 7.5 |','|---|---:|---:|---:|---:|---:|']
for row in suite_matrix:
 cells=[cell(row['results'][r]) for r in refs]
 lines.append(f"| `{row['suite']}` | "+' | '.join(cells)+' |')
lines += ['', '## Owned corrections verified','| Ruling / suite | Result |','|---|---|',
'| Rule 1 metadata — `rule1-meta-sql-pin` | 4/0/0 on all five cuts. |',
'| Rule 1 recall — `facts-recall-master-candidate-pin` | 3/0/0 on all five cuts. |',
'| J42 — `facts-publication-ruling-j-sql-pin` | 1/0/0 on 7.2–7.5; `ABSENT` on 7.1. |',
'| O43 — `purge-plan-sql-pin` | 4/0/0 only on 7.3; `ABSENT` on the other cuts. It audits statements 1/2/8 of the real 101-call plan, not an aggregate hash. |',
'| K44 — `facts-publication-ruling-k-sql-pin` | 1/0/0 only on 7.5; `ABSENT` elsewhere. |',
'| Rule 3 — `raw-sql-skip` | 7/0/0 on every cut. Exact source `9ec14cfff05407dd82b38851de98b24302608817`: D35 deleted; E36 retains `>=2` after `readPlannerStatsState`. |', '',
'## Residual HELD prerequisite fixtures','These 31 identities are not new Part 7 bugs and require no decision. Owner citations are from `rule2-owner-map.md` / `rule2-p1-boundary.md`; no prerequisite fixture, golden, or `BASE_SQL` helper was edited.','',
'| Group | Cases | Residual fixture identities | Real owner source | Why HELD |','|---|---:|---|---|---|']
for g in held_groups:
 lines.append(f"| {g['group']} | {g['count']} | {g['cases']} | `{g['owner']}` — `{g['fileline']}` | {g['reason']} |")
lines += ['', '## Execution evidence and handoff','- Command per present suite: `bun --no-env-file test --timeout=60000 ./<suite>`; one Bun process per file; outer timeout 300 seconds.',f'- Script, suite input, raw result JSON, and all 181 per-suite logs are preserved at `{handoff}/`.',f'- Original unchanged master baseline is retained from the prior census artifact at exact `{master_key}`.', '- Protected test remained unchanged during the refresh.', '', '## Not run','- Fresh master execution (the original exact-72 baseline was reused).','- Per-cut `typecheck` / `verify` (main-owned).','- Full PGLite/Postgres/PgBouncer/Rust-addon/managed-Rust/cargo/full-build gates; no overlap with the final-gate work.','- New fixes, golden edits, prerequisite `BASE_SQL` edits, PR/CI/bot/platform Test Report.','', '## Scope hygiene','- No production, golden, prerequisite helper, or source-suite edit was made by this census refresh. No PR, CI, bot contact, or platform submission occurred.']
(art/'part7-sqlpin-census.md').write_text('\n'.join(lines)+'\n')
