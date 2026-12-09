#!/usr/bin/env python3
"""Assemble immutable-source SQL-pin causal evidence; never execute repository code."""
import collections
import copy
import hashlib
import json
import re
import subprocess
from pathlib import Path

ROOT = Path('/code/.plans/part7-preserved-evidence')
REPO = '/code/garrytan/gbrain-part7-withdrawals'
CENSUS_PATH = Path('/code/.generated_artifacts/part7-sqlpin-census.json')
census = json.loads(CENSUS_PATH.read_text())
reports = {k: json.loads((ROOT / f'sqlpin-{k}-causes.json').read_text()) for k in ['caller', 'fact', 'golden', 'discovery']}
master_key = next(k for k in census['immutableRefs'] if k.startswith('master'))
MASTER = census['immutableRefs'][master_key]
cut_refs = {int(re.search(r'part7-(\d)', k)[1]): k for k in census['immutableRefs'] if k != master_key}
cut_shas = {i: census['immutableRefs'][r] for i, r in cut_refs.items()}
E3 = 'e3ece1a2b6786ab0180f454774b648b094ee613e'
MERGE = '5663bae4c2a7d8108598e2aa244544f8f00288e7'
proof = json.loads((ROOT / 'sqlpin-safe-refresh-proof.json').read_text())

def git(*args):
    return subprocess.check_output(['git', '-C', REPO, *args], text=True)

def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()

def uniq(xs):
    return list(dict.fromkeys(xs))

by_identity = {}
for group, report in reports.items():
    for raw in report['cases']:
        if group == 'caller':
            original = census['failureCasesConservative'][raw['censusIndex'] - 1]
            key = (original['suite'], original['case'])
        elif group == 'golden':
            name = raw['case']
            if raw['domain'] == '_classification':
                name = 'EO8 classification > every PostgresEngine prototype member is classified exactly once'
            else:
                name = 'EO8 SQL-text goldens (fake sql, flag off) > ' + name
            key = ('test/engine-sql-sql-text.test.ts', name)
        else:
            key = (raw['suite'], raw['case'])
        assert key not in by_identity, ('duplicate identity', key)
        by_identity[key] = (group, raw)
assert len(by_identity) == 44

# Explicit group decisions: options and recommendation remain separate from classification.
decisions = {}
def decision(key, cases, commits, blocked, question, options, recommendation):
    decisions[key] = dict(case_indices=cases, causal_commits=commits, why_blocked=blocked,
                          question=question, options=options, recommendation=recommendation)

decision('A', [1], [MERGE, '3752997fb98acc4b6131d230d0af5d1d87cdae6d', E3],
    'Required master attendance metadata is retained, but typed correlated/C-ordered aggregation differs from master LATERAL SQL; the pin is prerequisite-owned.',
    'Preserve exact master SQL or approve the additional aggregation/order rewrite?',
    ['Port the exact master scoped query, retaining all eight new fields, then separately authorize the prerequisite pin.',
     'Approve the correlated aggregation and C ordering explicitly, with alias/non-ASCII parity evidence, then separately authorize the prerequisite pin.'],
    'Option 1 under the byte-preservation contract. Never remove required metadata or silently refresh the prerequisite pin.')
decision('B', [2,3,4], [MERGE, 'f7922a38a14b4dffc3c6700f0daf8b724eca1fef', E3],
    'The three master safety guards are retained but follow rather than precede type/scope/cursor predicates; SQL bytes differ and expected text is prerequisite-owned.',
    'Align exact master predicate layout or grant a text-equivalence exception?',
    ['Align exact master order/layout, retaining rederive/quarantine/archive guards and parameter slots; separately authorize prerequisite pins.',
     'Explicitly approve the reordered equivalent SQL and prerequisite baseline changes.'],
    'Option 1. Do not revert the master guards to satisfy older pins.')
decision('C', [5], ['feb2bfec06b097712fa851d8f3efeff61b818eb7', E3],
    'Master intentionally removes an unbounded JIT probe when timeoutMs is present. SQL and bounded envelope match master, but the stale expected trace is prerequisite-owned.',
    'Authorize the prerequisite trace correction or hold it for its owner?',
    ["Delete only leading SELECT current_setting('jit') AS jit from the prerequisite expected trace, preserving BEGIN/SET LOCAL/query/COMMIT.",
     'Hold this prerequisite baseline until its owner makes the same correction.'],
    'Option 1. Never reintroduce the unbounded probe.')
for key, idx in [('D',35), ('E',36)]:
    raw = next(c for c in reports['caller']['cases'] if c['censusIndex']==idx)
    decision(key, [idx], raw['causalCommits'], raw['cause'],
        'Migrate the obsolete raw-SQL proxy contract or explicitly retain a narrowly scoped compatibility contract?',
        (['Fake typed table/deactivation/state members and assert actual Rust startup behavior; preserve served typed reads.',
          'Explicitly require capability-stripped non-Rust proxies to no-op, with a narrowly justified guard and dedicated tests.'] if idx==35 else
         ['Assert typed member delegation and dedicated SQL contracts instead of raw-entry count.',
          'Retain raw-entry counting only with instrumentation of target-bound typed SQL too; do not merely lower >=2 to 1.']),
        'Option 1. The stand-in prerequisite lost the original test migration; neither result proves a native Rust startup regression.')
for key, indices, group in [('F',[22,23],'slots'),('G',[26,27],'cues'),('H',list(range(30,35)),'nearest'),('I',[24,25,28,29],'pool_keys'),('J',[42],'relink'),('K',[44],'cron')]:
    raw=next(c for c in reports['fact']['cases'] if c.get('group')==group)
    text=raw['recommended_action']
    # Preserve the original detailed choices verbatim in each case as well.
    option_map={
      'slots':['Port master MATERIALIZED candidate/source filtering and value projection/order before own-case repin.', 'Explicitly accept older query plan and column order with a performance/parity waiver.'],
      'cues':['Port master candidate-bounded cue SQL, source scope and value projection through SQL/native before own-case repin.', 'Explicitly accept older performance/projection behavior with parity evidence.'],
      'nearest':['Preserve master value projection and reconcile ANN wrapper, ordering and placeholders before own-case repin.', 'Explicitly approve prerequisite inner-ANN/outer-id ordering and duplicate/renumbered binds, backed by parity/performance evidence.'],
      'pool_keys':['Restore master default collation before own-case repin.', 'Explicitly approve prerequisite C collation with non-ASCII/locale and LIMIT-result evidence.'],
      'relink':['Keep master safety port and replace own obsolete no-query fixture with real nonempty candidates and all/none/windows coverage; leave prerequisite BASE_SQL unchanged.', 'Explicitly retain legacy no-query fixture and authorize its neutral TRUE/FALSE SQL baseline.'],
      'cron':['Give own case explicit exact-master SQL and appended [false, []] binds, leaving prerequisite helper untouched.', 'Separately authorize prerequisite BASE_SQL.countConversationPagesToExtract refresh.']}
    commits=uniq([raw['causal_sql_commit']] + ([raw['causal_cut_merge_commit']] if raw.get('causal_cut_merge_commit') else []) + raw.get('additional_causal_commits',[]) + ([raw['master_caller_change_commit']] if raw.get('master_caller_change_commit') else []) + ([raw['prerequisite_pin_commit']] if raw.get('prerequisite_pin_commit') else []))
    decision(key,indices,commits,raw['master_match'], 'Choose the master-preserving fix or explicitly authorize the differing baseline/behavior.',option_map[group],text)
for key, indices in [('L',[37,38]),('M',[39,40]),('N',[6,7]),('O',[43])]:
    identity=census['failureCasesConservative'][indices[0]-1]
    raw=by_identity[(identity['suite'],identity['case'])][1]
    d=raw['decision']
    commits=uniq([raw['causal_sql_commit']] + ([raw['causal_pin_commit']] if raw.get('causal_pin_commit') else []) + ([raw['causal_cut_merge_commit']] if raw.get('causal_cut_merge_commit') else []) + raw.get('additional_causal_commits',[]))
    decision(key,indices,commits,d['why_blocked'],d['question'],list(d['options'].values()),d['recommendation'])
for idx, raw in enumerate(reports['golden']['cases'],8):
    key='P'+str(idx-7)
    domain=raw['domain']
    if domain=='_classification':
        opts=['Separately authorize the expanded inventory after reviewing new/reassigned ownership and per-cut additions.', 'Keep legacy inventory scope and cover the new surface in an independently approved inventory harness.']
    elif domain=='_driver':
        opts=['Audit exec.run versus executeRaw, gauge routing and explicit simple:false, then separately authorize added driver coverage.', 'Keep added source/code-edge driver cases in their own approved parity harness, preserving existing driver entries.']
    elif domain=='code-edges':
        opts=['Preserve original raw route, then explicitly authorize only the three exact-master SQL additions in the prerequisite golden.', 'Explicitly approve changed exec.run routing/gauge/options and separately authorize SQL and driver baselines.']
    else:
        opts=['Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.', 'Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.']
    decision(key,[idx],raw['causal_commits'], 'Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. '+str(raw.get('master_caller_sql_matches','Inventory/driver additions require independent baseline review.')),
             f'How should the prerequisite {domain} baseline and its behavior be owned?',opts,raw['decision'])
case_decision={i:key for key,d in decisions.items() for i in d['case_indices']}
assert len(case_decision)==40

cause_short = {
1:'Master metadata port adds eight fields; typed correlated/C-order alias query is not master LATERAL SQL.',
2:'Master rederive/quarantine/archive guards appended after predicates rather than master ordering.',
3:'Same guards; sources/since $4/$5 and cursor $6 retained, but exact layout differs.',
4:'Same guards; source $4 and cursor $5 retained, but exact layout differs.',
5:'Stale prerequisite trace expects JIT probe that master bounded-timeout path intentionally omits.',
6:'Canonical published-works seventh kind absent from prerequisite six-kind bound-array pin.',
7:'Same seventh-kind addition in both lock and read arrays; order/lane unchanged.',
8:'Prerequisite expands classification631→2602 (+1971,78 reassigned); later cuts grow inventory.',
9:'Prerequisite C ordering/keysets and snapshot fingerprint whitespace change; not original master SQL.',
10:'Prerequisite C/BFS ties, deterministic aggregates, path wrapper and snapshot/fingerprint changes.',
11:'DISTINCT tag and ORDER BY tag gain COLLATE C.',
12:'Session-zone timestamp/current_date expressions become explicit UTC.',
13:'Coverage expands; C ordering, JSON and parameter protocols also differ.',
14:'C source tie ordering plus snapshot/fingerprint changes.',
15:'C ordering and ANN inner/outer distance,id tie shape differ.',
16:'C-ordered aggregates and tie ordering differ.',
17:'Three added code-edge SQL texts equal master; prerequisite golden and changed exec.run route block automatic refresh.',
18:'41 added source/code-edge driver variants; audit exec.run/raw gauge and explicit simple:false; no old driver entry changes.',
19:'Master quarantine renderer +26 chars; original master query equals typed bytes (local).',
20:'Same quarantine change; original master equals typed 52104-char private-hidden query.',
21:'Same quarantine change; original master equals typed bytes (remote trust floor).',
22:'Quarantine text triggers failure; master MATERIALIZED/source-bounded shape missing and value column order differs.',
23:'Quarantine +13 plus stale +9 value projection digest; master MATERIALIZED/source-bounded shape missing.',
24:'Quarantine immediate trigger; prerequisite C DISTINCT/order differs master default collation.',
25:'Same C/default-collation gap with remote/trust source scope.',
26:'Quarantine trigger; missing master MATERIALIZED candidate/source filtering and f.value.',
27:'Same missing candidate/source/value port in remote variant.',
28:'Quarantine trigger; prerequisite C on pair DISTINCT/order differs master default collation.',
29:'Same pair C/default-collation gap under all filters.',
30:'Quarantine trigger; prerequisite ANN wrapper/ties/binds and missing value differ master.',
31:'Same ANN/projection gap, declared dimensions.',
32:'Same ANN/projection gap, halfvec.',
33:'Same ANN/projection gap, HNSW strict_order statement envelope.',
34:'Same ANN/projection gap, HNSW off envelope.',
35:'Lost prerequisite test migration: PGLite-kind no-raw proxy reaches refused executeRaw after typed table probe.',
36:'Target-bound typed reads bypass proxy raw spy; count1 not>=2, not missing DB reads.',
37:'Prerequisite inserts fingerprint_v2 fallback between current and v1.',
38:'Prerequisite adds fingerprint_v2 to match IN list.',
39:'Prerequisite C collation added to split-fence region cursor and order.',
40:'target_pages unchanged; sample_slugs adds C order.',
41:'Own pin falsely expects C order; unchanged master/typed member uses ORDER BY 1, same JSON bind.',
42:'Master safety port changes neutral no-query template; actual master always supplies candidate facts.',
43:'Own pin copied six-bind typed chunk capture; current/master raw chunk uses five binds; index8 alone explains digest.',
44:'Master cron exclusion restored with $6/$7 defaults false,[]; stale expected BASE_SQL is prerequisite-owned.'}

cases=[]
log_contents={}
for i, old in enumerate(census['failureCasesConservative'],1):
    key=(old['suite'],old['case'])
    group,raw=by_identity[key]
    first=int(re.search(r'part7-(\d)',old['firstRef'])[1])
    master_result=census['refs'][master_key]['results'][old['suite']]
    mstatus='ABSENT' if master_result['caseCounts']['kind']=='ABSENT' else 'PASS'
    assert mstatus=='ABSENT' or master_result['caseCounts']['fail']==0
    if group=='caller':
        causal=raw['causalCommits']; pin=raw['pinOrigin']; delta=raw['cause']; match=raw['masterCallerMatches']; action=raw['decision']
    elif group=='golden':
        causal=raw['causal_commits'];pin=raw['pin_owner'];delta=cause_short[i];match=raw.get('master_caller_sql_matches');action=raw['decision']
    else:
        causal=uniq([raw[f] for f in ['causal_pin_commit','causal_sql_commit','causal_cut_merge_commit','master_caller_change_commit','prerequisite_pin_commit'] if raw.get(f)]+raw.get('additional_causal_commits',[]))
        pin=raw.get('prerequisite_pin_commit',raw.get('pin_owner_commit'));delta=raw['immediate_delta'];match=raw['master_match'];action=raw['recommended_action']
    safe=raw.get('resolution')=='AUTHORIZED_OWN_PART7_PIN_REFRESH'
    failed=uniq(old['fails'])
    observations={}
    for label in census['immutableRefs']:
        r=census['refs'][label]['results'][old['suite']]
        observations[label]=dict(sha=census['immutableRefs'][label],status='ABSENT' if r['caseCounts']['kind']=='ABSENT' else ('CASE_FAIL' if label in failed else 'CASE_NOT_LISTED_AS_FAIL'),suite_case_counts=r['caseCounts'],log=r['log'])
    relevant_logs=uniq([master_result['log'],census['refs'][old['firstRef']]['results'][old['suite']]['log']]+([census['refs'][cut_refs[5]]['results'][old['suite']]['log']] if i==44 else []))
    for log in relevant_logs:
        p=Path(log)
        assert p.exists(),log
        log_contents[log]={'sha256':digest(p),'text':p.read_text()}
    case=dict(census_index=i,suite=old['suite'],case=old['case'],classification='CUT-ONLY',
        evidence_kind='startup-capability-test' if i in [35,36] else 'sql-golden-or-inventory',
        master_status=mstatus,master_case_counts=master_result['caseCounts'],first_cut=first,first_cut_ref=old['firstRef'],first_cut_sha=cut_shas[first],
        failed_refs=failed,failed_shas=[census['immutableRefs'][f] for f in failed],
        causal_commits=causal,pin_ownership=pin,immediate_delta=delta,concise_cause=cause_short[i],
        original_master_comparison=match,resolution='NARROW_OWN_PART7_PIN_REFRESH_SUGGESTED' if safe else 'DECISION',
        safe_own_part7_pin_refresh_suggested=safe,decision_id=case_decision.get(i),recommended_action=action,
        observations=observations,embedded_log_keys=relevant_logs,source_group=group,source_evidence=copy.deepcopy(raw))
    if i in [19,20,21]:case['independent_exact_master_render_proof']=proof[i-19]
    if i==41:case['suggested_pin_change']={'old':'ORDER BY s.id COLLATE "C"','new':'ORDER BY 1','unchanged_params':['["coverage"]']}
    cases.append(case)

# Preserve complete read-only source diffs for caller scope too; other scopes already embed theirs.
caller_diffs={
 'metadata_and_chronicle_preservation':git('diff',MERGE+'^1',MERGE,'--','src/core/engine-sql/cli-reads-import.ts','src/core/engine-sql/chronicle-reads.ts'),
 'master_jit_timeout_change':git('show','feb2bfec06b097712fa851d8f3efeff61b818eb7','--','src/core/postgres-engine.ts'),
 'prerequisite_deactivation_migration':git('diff',E3+'^1',E3,'--','src/core/persistence/deactivation.ts'),
 'original_connect_gate_and_test_migration':git('show','4e0f4976c4127a1fff7fca97ba8735363427c22e','--','src/core/persistence/deactivation.ts','test/raw-sql-skip.test.ts'),
 'master_attendance_metadata_change':git('show','3752997fb98acc4b6131d230d0af5d1d87cdae6d','--','src/core/link-reconciliation.ts'),
}
caller_excerpts={}
for sha,path,lo,hi in [
 (MASTER,'src/core/link-reconciliation.ts',35,55),(MASTER,'src/core/link-reconciliation.ts',275,290),
 (cut_shas[1],'src/core/engine-sql/cli-reads-import.ts',190,218),
 (MASTER,'src/core/chronicle/backfill.ts',112,160),(cut_shas[1],'src/core/engine-sql/chronicle-reads.ts',28,91),
 (MASTER,'src/core/repair/origin-carry.ts',180,201),(cut_shas[1],'src/core/engine-sql/retention-purge.ts',96,112),
 (cut_shas[1],'src/core/persistence/deactivation.ts',332,365),(cut_shas[1],'src/core/persistence/managed-mode.ts',48,100),
 (cut_shas[1],'test/raw-sql-skip.test.ts',30,102),(cut_shas[1],'src/core/rust-engine/store-members/connect-gate.ts',1,58)]:
    lines=git('show',sha+':'+path).splitlines()
    caller_excerpts[f'{sha}:{path}:{lo}-{hi}']='\n'.join(f'{n}: {lines[n-1]}' for n in range(lo,min(hi,len(lines))+1))

hypotheses=[dict(scope=scope,**h) for scope,r in reports.items() for h in r['hypotheses']]
counts=dict(total_cases=len(cases),sql_golden_inventory_cases=42,startup_cases=2,cut_only=44,inherited=0,sandbox_only=0,unclassified=0,
            own_part7_narrow_refresh_suggestions=4,decision_cases=40,
            first_appearance_by_cut={str(i):sum(c['first_cut']==i for c in cases) for i in range(1,6)},
            master_case_status=dict(collections.Counter(c['master_status'] for c in cases)),evaluated_hypotheses=len(hypotheses))
result=dict(schema='part7-sqlpin-causal-supplement/v1',scope='Completed read-only causal classification; no production/test/pin changes.',
    supersedes='Classification and erroneous first-appearance prose in original census, not its raw execution data.',
    census={'path':str(CENSUS_PATH),'sha256':digest(CENSUS_PATH)},immutable_refs=census['immutableRefs'],counts=counts,
    classification_rules={'INHERITED':'Only an exact-master executed failure; none here.',
      'CUT-ONLY':'Observed failing exact cut; exact master passes or suite is ABSENT. Earlier-prerequisite origin does not make it inherited.',
      'SANDBOX-ONLY':'Requires confirmed environmental explanation; none of these failures qualifies.',
      'ABSENT':'Suite does not exist at exact ref. Never treated as an inherited or passing test.',
      'NARROW_OWN_PART7_PIN_REFRESH_SUGGESTED':'Both own-part7 expected-text ownership and exact original-master SQL comparison proved; suggestion only, no pin changed.',
      'DECISION':'Causal classification is complete, but behavior/baseline ownership or master-byte parity bars automatic refresh.'},
    cases=cases,decisions=decisions,hypotheses=hypotheses,
    independent_contested_render_proof=proof,
    preserved_full_source_evidence={k:{f:v for f,v in r.items() if f!='cases'} for k,r in reports.items()},
    caller_full_relevant_diffs=caller_diffs,caller_original_master_and_cut_excerpts=caller_excerpts,
    embedded_census_logs=log_contents,
    scope_and_limitations=[
      'Classifies exactly the44 supplied census identities, not all tests or all possible engine regressions.',
      '42 SQL/golden/inventory cases plus2 startup capability cases. No production or pin edits, branch switches, builds or diagnostics in the shared checkout.',
      'Source review uses immutable git show/diff. One permitted detached scratch worktree rendered synthetic SQL only, with no database; its script and results are preserved and worktree removed.',
      'Full engine gates (Postgres/PGLite/Rust parity, addon build/managed Rust arm, DATABASE_URL lanes) are not established by fake SQL capture or source equivalence.',
      'EO8 display collapses whitespace; textSha256 hashes canonical pre-collapse SQL. Bun-elided displays are marked, never asserted byte-equal from truncated output.',
      'Original executeRaw runUnsafe already defaults prepare=true. The driver concern is route/raw gauge and explicit simple:false, not a claimed unprepared original path.',
      'Gstack investigate install check failed: no checkout at /home/ubuntu/.local/share/gstack. Infrastructure report8740; no gstack workflow claimed.',
      'Part6/matcher11227 hold and held fence test remain untouched. No PR, CI, bot or external contact.',
      'No cloud resources created;0 VMs left.'],
    source_artifacts={k:{'json_path':str(ROOT/f'sqlpin-{k}-causes.json'),'json_sha256':digest(ROOT/f'sqlpin-{k}-causes.json')} for k in reports},
    scratch_cleanup={'path':'/code/sqlpin-classify-scratch','removed':not Path('/code/sqlpin-classify-scratch').exists(),
      'preserved_script':str(ROOT/'sqlpin-render-diagnostic.ts'),'script_sha256':digest(ROOT/'sqlpin-render-diagnostic.ts')})
assert result['scratch_cleanup']['removed']
assert counts['first_appearance_by_cut']=={'1':40,'2':2,'3':1,'4':0,'5':1}
assert counts['master_case_status']=={'ABSENT':27,'PASS':17},counts['master_case_status']
assert [c['census_index'] for c in cases if c['safe_own_part7_pin_refresh_suggested']]==[19,20,21,41]
assert all(c['decision_id'] and len(decisions[c['decision_id']]['options'])>=2 for c in cases if c['resolution']=='DECISION')
assert {(c['suite'],c['case']) for c in cases}==set(by_identity)
(ROOT/'sqlpin-causes.json').write_text(json.dumps(result,indent=2,ensure_ascii=False)+'\n')

md=[]
def add(s=''):md.append(s)
def esc(s):return str(s).replace('|','&#124;').replace('\n',' ')
def commit_link(sha):return f'[{sha[:8]}](https://github.com/garrytan/gbrain/commit/{sha})'
def source_link(sha,path,line=None):return f'https://github.com/garrytan/gbrain/blob/{sha}/{path}'+(f'#L{line}' if line else '')
add('# Part7 SQL-pin causal classification supplement')
add('')
add('## TL;DR — what we learned and what to do')
add('')
add('All **44 distinct census failures are CUT-ONLY** against exact master: **0 INHERITED, 0 SANDBOX-ONLY, 0 unclassified**. This means the failing cut differs from master; it does not mean all44 were caused by an own-part7 commit or represent a production regression. For these44 identities, master has **17 passing cases** and **27 cases in ABSENT suites**. ABSENT is never inherited and is not an executed pass.')
add('')
add('**Four narrow own-part7 expected-text refreshes qualify:** contested-proposal local/private-hidden/trust-floor (cases19–21) and covered sources (case41). The other **40 require DECISION**, with concrete options below. Many retain prerequisite-owned baseline changes, missing master query/projection ports, or deliberate SQL semantics. Do not regenerate them as a group.')
add('')
add('We learned the two raw-skip failures are a **lost prerequisite test migration**, not inherited failures and not proven native-Rust startup regressions. We also isolated the purge101 digest to **one wrong capture boundary**: index8 typed six-bind chunk SQL versus retained master raw five-bind SQL. Do not migrate the caller merely to recreate the obsolete hash.')
add('')
add('**Correction to older census prose:** first appearances are **40 in part7-1, 2 in part7-2, 1 in part7-3, 0 in part7-4, 1 in part7-5**. These are distinct case identities, not suite counts or repeated Bun summary lines. Earlier preliminary five-refresh advice is superseded: cron SQL matches master but its shared expected helper is prerequisite-owned, leaving **4 refresh suggestions /40 decisions**.')
add('')
add('No production, test or pin changes were made. The shared checkout was not switched or used for builds/diagnostic execution. Part6/matcher11227 and the held fence test remain untouched. No PR/CI/bot contacts. The permitted isolated SQL-render scratch worktree was removed after preserving its script/results.')
add('')
add('## Exact comparison points and method')
add('')
add('| Ref | Immutable commit |')
add('|---|---|')
add(f'| exact master | `{MASTER}` |')
for i in range(1,6):add(f'| part7-{i} | `{cut_shas[i]}` |')
add('')
add('The supplied census JSON is the execution authority; this report supersedes its unclassified labels and erroneous first-appearance prose. `immutableRefs` supplies SHAs; the census per-cut `refs[].sha` labels are not used as commit IDs. Duplicate failure-summary refs are deduplicated. Immutable full relevant source diffs and original-master caller expressions were reviewed, not inferred from test names. First cut is observation time; causal commit is separately traced. Master already invokes typed members for withdrawal discovery and covered sources, so their typed master implementation and original extraction-era raw caller were compared where applicable.')
add('')
add('The combined JSON embeds normalized evidence for all44, full supporting diffs/excerpts from all four investigations, full selected census logs, original expected/received golden objects, every evaluated hypothesis and the independent exact-master contested rendering proof. Bun-elided SQL displays are flagged. Display whitespace normalization is not confused with raw/canonical text hash equality.')
add('')
add('## One line per exact failing case')
add('')
add('Every row is **CUT-ONLY**. `PASS` means the exact master suite executed with zero failures; `ABSENT` means that suite was missing. `REFRESH` means only a narrow own-part7 suggestion, not an applied edit. Causal links include the direct changing commit and relevant original-master/prerequisite provenance; full roles are retained per case in JSON. Decision references are implementation/baseline decisions, not unclassified causes.')
add('')
add('| # | Exact suite / exact failing case | Classification | Master | First cut | Precise causal commits | Causal text / resolution |')
add('|---|---|---|---|---|---|---|')
for c in cases:
    resolution='REFRESH' if c['safe_own_part7_pin_refresh_suggested'] else f"DECISION {c['decision_id']}"
    add(f"| {c['census_index']} | `{esc(c['suite'])}` — {esc(c['case'])} | CUT-ONLY | {c['master_status']} | part7-{c['first_cut']} `{c['first_cut_sha'][:8]}` | {', '.join(commit_link(s) for s in c['causal_commits'])} | {esc(c['concise_cause'])} **{resolution}** |")
add('')
add('## The four narrow refresh suggestions')
add('')
add('### Cases19–21: contested proposal pairs — own pin83e018; master quarantine renderer427f5b25, applied5663bae4')
add('')
add('Typed `src/core/engine-sql/facts-trust.ts:682–702` matches original master `src/core/facts/contested-claims.ts:27–48`: same headers, tails, active/world predicates, readable/read-policy clauses, policy-specific source/trust/private filters and id bind. Shared renderers were verified identical. An isolated fake-driver render evaluated the original-master query expression and compared exact typed bytes for all three policy variants; no database was used.')
add('')
add('The facts quarantine fragment changes from `NOT EXISTS (... AND (COALESCE(elig_qp.frontmatter, \'{}\'::jsonb) ? quarantine_key))` to `(alias.source_markdown_slug IS NULL OR NOT EXISTS (... AND (elig_qp.frontmatter ? quarantine_key)))`. The source literal supplies the real key; this description abbreviates only that constant. Net +13 characters per occurrence, twice for contested n/o (+26). Keep every private/trust/RLS/read-policy clause. Only update the own expected SQL/digest, never production filtering.')
add('')
add('| Variant | Exact new length | Exact SHA-256 of rendered SQL | Master equals typed |')
add('|---|---:|---|---|')
for p in proof:add(f"| {p['label']} | {p['length']} | `{p['sha256']}` | true |")
add('')
add('The private-hidden old length52078 becomes **52104**, SHA-256 **`661300b8c77813560491b2e3b1d0006d3e553de0492fa128dd254a5132f6e54e`**. This is not permission to repin the other13 pool/nearest/cue assertions in the same file.')
add('')
add(source_link(MASTER,'src/core/facts/contested-claims.ts',27))
add('')
add('### Case41: covered sources — own pin73c7d901 is incorrect')
add('')
add('Change only expected `ORDER BY s.id COLLATE "C"` to **`ORDER BY 1`**. The entire `src/core/engine-sql/belief.ts` blob is equal on exact master/cut; its extraction-era original raw caller also used `ORDER BY 1`. Preserve the bound JSON string exactly: `params = [\'["coverage"]\']`. JSON quoting does not cause this failure. Do not change production collation to match the incorrect own test.')
add('')
add(source_link(MASTER,'src/core/engine-sql/belief.ts',51))
add('')
add('## Why other cases are not automatic stale-pin refreshes')
add('')
add('### Caller/master preservation: cases1–7')
add('')
add('- **Metadata1:**5663bae4 carries master3752997f attendance fields: `page_aliases`, `email`, `emails`, `subtype`, `legacy_type`, `category`, `source_type`, `tags`. Master `link-reconciliation.ts:43–50,283–287` uses `LEFT JOIN LATERAL` and unordered `jsonb_agg(alias_norm)`; typed `cli-reads-import.ts:200–213` uses correlated scalar aggregation ordered C, different column order and C page order. Enhancement intent is retained, exact SQL is not.')
add('- **Chronicle2–4:**5663bae4 ports masterf7922a38 rederive/quarantine/archive guards. Original master `chronicle/backfill.ts:118–123,145–153` puts guards before type/pattern/scope/cursor conditions; typed `chronicle-reads.ts` appends them. Default cursor$4, sources/since/cursor$4/$5/$6, source/cursor$4/$5, attempt cap5 and limit500 remain. Keep safety guards; text order/layout is not master identical.')
add('- **Origin5:**masterfeb2bfec puts timeout handling before `needsJitOff`, intentionally avoiding `SELECT current_setting(\'jit\') AS jit`. Master/cut `executeRaw` bodies are byte-identical and origin-carry caller blob is `7e8b8dd652f5bf66eb7e71d9efc5be2a309e51af`. The SQL and `{timeoutMs:120000,jitOff:true,prepare:false}` match. Only the leading expected JIT probe is stale, but prerequisitee3 owns it.')
add('- **Connectors6–7:**mastera23587ce adds valid seventh kind `published-works`;5663bae4 brings that canonical list into cuts. The two prerequisitee3 pins still hard-code six. One extra array member changes the unlocked query; it changes both lock/read arrays in the locked variant. SQL, order and lane match those pins. Original master caller is **`src/core/persistence/connector-checkpoint-migration.ts:43,109`**, not item-holds: master renders inline `IN (CONNECTOR_KINDS_SQL)`, typed renders `ANY($1::text[])`. Intended membership matches but bytes/protocol and baseline ownership do not qualify.')
add('')
add('### Facts pool/recall: cases22–34')
add('')
add('All16 rest-site assertions first break on master427f5b25 quarantine rendering applied by5663bae4. That identifies the immediate failure, not complete master parity. For the remaining13:')
add('')
add('- **Slots22–23:**masterf7922a38 `fact-relevance.ts:397–442` has `WITH cand AS MATERIALIZED`, authorized-source/scoped-slot filtering and uniqSources/uniqSlugs/uniqDims extra binds. Typed retains older direct scan. Masterf3589f3e projects `f.value` before `f.value_hash`; own80f189d6 adds it after hash. Remote stale length27166→27188 is +13 quarantine +9 `, f.value`.80f189d6 is an ancestor of all five exact cuts, not a later-only cause.')
add('- **Cues26–27:**master `fact-relevance.ts:732…` has MATERIALIZED candidate/source filtering, uniq arrays and `f.value`; typed omits these. Port masterf7922a38/f3589f3e before pinning.')
add('- **Nearest30–34:**master is a single SELECT with distance order, `f.value` and reused vector/model/dimension slots. Prerequisitee3 uses inner ANN LIMIT plus outer distance,id tie-break, duplicates/renumbers binds and omits value. These can change projection, tie outcomes and query planning; not privacy-text-only staleness.')
add('- **Pool keys24–25,28–29:**prerequisitee3 adds four `COLLATE "C"` uses per query in DISTINCT and ORDER BY. Original master uses default collation; non-ASCII order and LIMIT-selected rows can change.')
add('')
add('### Relink42 and cron44')
add('')
add('- **Relink42:**d73fd8f7 ports master36fdbb02 candidates plus active scope `{kind:none|all|windows; replace; live}`. The obsolete fixture passes no query, yielding neutral `TRUE AND`, `CASE WHEN FALSE…` and formatting changes. Actual master always sends nonempty candidates and `ANY($3::text[])`; no matching master whole-page no-query call exists. The actual typed candidate template retains master all/none/windows semantics. Keep safety, redesign own fixture with realistic candidates and active-window cases; shared BASE_SQL is prerequisite-owned.')
add('- **Cron44:**fc68ddd0 ports masterf5f1c108 plannedAdmissions filter `cronExcludedPageSql(p,$6,$7)` with defaults `false, []`. Full noise-scrubber-config blob is identical; typed SQL/binds match master. However the expected BASE_SQL helper originatede3, even though own83e018 added the test case. It therefore requires an explicit own-case expectation or separately authorized prerequisite-helper correction, not automatic shared-helper repinning.')
add('')
add('### Raw-skip35–36: root cause beyond the exception')
add('')
add('Exact master executes the unchanged suite **8pass/0fail**; cuts execute6pass/2fail. Prerequisite **e3ece1a2**, carrying original **4e0f4976**, removes `lacksRawSql` cleanup early-return and replaces raw table/deactivation reads with typed members. Its old proxy still reports `kind:pglite`, drops only `raw_sql`, and binds non-raw methods to the underlying PGLite target. Thus typed `hasPersistenceTable` succeeds, then `readPersistenceBrain(proxy)` follows its PGLite branch into refused `executeRaw`.')
add('')
add('Observed error: **`OperationError` / `engine_capability_missing`**, detail **`member=executeRaw capability=raw_sql outcome=none written=nothing`**, stack **`managed-mode.ts:97 → deactivation.ts:345 → raw-sql-skip.test.ts:84`**. The control sees1 instead of>=2 because target-bound typed reads bypass the proxy raw spy, not because required database reads were dropped.')
add('')
add('Tracing further proves the migration mismatch: original4e0f4976 **also removed the obsolete cleanup test**, but stand-ine3 retained the old master test blob while carrying the production change. Test blob `045d6da34f644753df5968e2ab86f89e896c5e69` is equal on master/all cuts. Real Rust serves typed writer state, persistence tables and retired-deactivation reads, so these proxy failures do not prove native Rust startup is broken. Migrate fixtures/assertions, do not blanket restore no-raw skips or simply lower the count. Both are CUT-ONLY relative to passing master, never INHERITED or blamed on83e018.')
add('')
add('### Withdrawal37–40')
add('')
add('Master suite passes4/0; all cuts fail0/4. Caller and test blobs are unchanged master/cuts; master caller already invokes `readWithdrawalDiscovery`. Prerequisitee3 is the exact changing commit:')
add('')
add('| Case | Actual SQL delta versus exact master member |')
add('|---|---|')
add('|37 claim_keys|`COALESCE` adds a `gbrain_fact_fingerprint_v2` lookup between current and v1; retained-v2 fallback precedence is behavior, not formatting.|')
add('|38 claim_matches|fingerprint IN adds v2 alongside current/v1.|')
add('|39 split_fence_slots|`m.region COLLATE "C"` in both cursor tuple and ORDER BY; non-ASCII pagination can differ.|')
add('|40 target_pages + sample_slugs|target_pages stays equal; sample `ORDER BY slug` becomes `ORDER BY slug COLLATE "C" LIMIT 20`.|')
add('')
add('Existing pin origina9c0908f is not own-part7; exact master lacks v2/C changes. Decide compatibility/ordering explicitly before authorizing prerequisite baseline changes.')
add('')
add('### Purge43: exact101-statement digest isolation')
add('')
add('Only cut3 contains this failing suite; master and cuts1,2,4,5 are ABSENT. Own pin **4ed12f9f** copies unchanged capture **ddf550db**, but not its chunk-caller migration. Cut/master `facts/withdrawal-discovery.ts:153…` still emits the raw chunk query. Static reconstruction, without repository imports or database execution, reproduces both digests:')
add('')
add('| Sequence | Statements | SHA-256 |')
add('|---|---:|---|')
add('|Current cut3 / pin-introduction behavior|101|`04090ae4d65abec9e6103fb5bfeccbc15ffb0814722bc9f1fdd93745d1b37e38`|')
add('|Replace ONLY zero-based index8 with capture-era typed chunk statement|101|`cfd632242d68cb5af88173307fdf3d06ff5ff6f8c50e141f3ca62682012d95cc` — exact expected pin|')
add('')
add('All100 other statements, order and lanes remain equal. Current/master raw chunk binds are **`["src-a", "[]", 0, 128, []]`** with source$1,keyJSON$2,after$3,limit$4,subjects$5 reused. Capture-era typed chunk binds are **`["src-a",0,[],[],"[]",128]`** with source$1,after$2,subjects$3/$4,keyJSON$5,limit$6, plus FROM/indentation differences. This proves the wrong capture boundary; learning_items/probe count, order, JSON escaping and later safety changes do not explain this red.')
add('')
add('Still **DECISION**, not strict automatic refresh: the full typed sequence differs from original master at index1 `planFactPurgeIds` repeated subject$4/$5, explicit casts and newline; index2 takes indentation; prerequisite v2 at index3 and C at index7. Activation73c7d901/memberd029699d ande3 provenance are included in JSON. Keep master raw chunk read; either restore exact master protocol first and separately decide v2/C, or explicitly authorize all deltas plus corrected own hash after parity. Prefer an audited per-statement baseline over another opaque wrong-boundary hash.')
add('')
add('### EO8 goldens8–18')
add('')
add('Exact master15/0, every cut4/11. Prerequisite **e3ece1a2** causes all domain SQL/coverage deltas; **a5556758** adds48 classification members. The eight changed behavior domains are not original-master SQL. The code-edge SQL addition is master-identical but its golden is prerequisite-owned and route changed. All ten SQL/driver capture objects are identical across five cuts; classification alone grows **2602/2625/2625/2626/2630**.')
add('')
add('Classification grows631→2602: **+1971 members,78 reassigned,no removals**;e3 adds1923 present members anda555 adds48. Nine domain golden objects contain **74 changed method keys /146 variants** (coverage additions included); driver adds41 variants with no changed old entry. Normalizer, fragment, executor and dialect are unchanged. Original raw `runUnsafe` already defaults `prepare:true`: do not misreport it as unprepared; audit raw gauge routing and explicit `simple:false` separately.')
add('')
add('Below is the complete per-member/variant textual causal index. Full old/new objects and hashes, immutable source excerpts and full relevant diffs are embedded in JSON; elided Bun display strings are never used to assert raw byte equality.')
add('')
add('| Case/domain | Member / variant | Exact causal delta (all prerequisitee3 unless classification noted) |')
add('|---|---|---|')
for c in cases:
    if c['source_group']!='golden':continue
    raw=c['source_evidence']
    if raw['domain']=='_classification':continue
    for m in raw['members']:
        add(f"| {c['census_index']}/{raw['domain']} | `{esc(m['member'])}` / {esc(m['variant'])} | {esc(m['delta'])} |")
add('')
add('## Actionable decisions for all40 remaining CUT-ONLY cases')
add('')
add('These are findings/recommendations for the parent owner, not permission to edit prerequisite pins. Each decision names causal commits, why automatic refresh is blocked, concrete alternatives and a recommendation. Taking any code fix still requires the standing approval workflow; this diagnostic changes no code.')
add('')
for key,d in decisions.items():
    add(f"### {key} — cases {', '.join(map(str,d['case_indices']))}")
    add('')
    add('**Cause:** '+', '.join(commit_link(s) for s in d['causal_commits'])+'.')
    add('')
    add('**Why blocked:** '+d['why_blocked'])
    add('')
    add('**Question:** '+d['question'])
    for n,opt in enumerate(d['options'],1):add(f'{n}. {opt}')
    add('')
    add('**Recommendation:** '+d['recommendation'])
    add('')
add('## Every evaluated hypothesis and outcome')
add('')
add('No causal hypothesis remains unclassified. Similar hypotheses from distinct scopes are retained so rejection of a generic explanation cannot hide a scope-specific exception.')
add('')
for n,h in enumerate(hypotheses,1):
    add(f"{n}. **[{h['scope']}] {h['hypothesis']} — {h['verdict']}.** {h.get('why',h.get('evidence',''))}")
add('')
add('## Evidence, validation and limits')
add('')
add(f"- Census: `{CENSUS_PATH}`; SHA-256 `{digest(CENSUS_PATH)}`. Selected first-failure/master logs are preserved verbatim inside the combined JSON, including cut5 cron evidence.")
add(f"- Combined JSON has exactly44 unique census identities in census order;42 SQL/golden/inventory +2 startup,44 CUT-ONLY,4 narrow refresh suggestions,40 DECISION. All40 map to concrete two-option decisions. All{len(hypotheses)} evaluated hypotheses retained. Master17PASS/27ABSENT; no absent suite classified inherited.")
add('- Supporting `sqlpin-{caller,fact,golden,discovery}-causes.{md,json}` remain in this evidence directory; their source evidence is also embedded in the combined JSON rather than depending on those files alone.')
add('- Exact contested renderer: `sqlpin-render-diagnostic.ts`; result `sqlpin-safe-refresh-proof.json`. Purge static proof: `sqlpin-static-sequence.py` / `.json`. The only added scratch script and node_modules symlink were removed before the owned worktree was removed. No unrelated worktree was touched.')
for item in result['scope_and_limitations'][3:]:add('- '+item)
add('')
add('## Conclusion')
add('')
add('Refresh only the three own contested pins and one own covered-sources expectation under the narrow existing authorization. For every other case, use the named decision rather than a blanket baseline reset. Preserve master safety enhancements and valid published-works membership; resolve missing master query/projection ports and prerequisite ownership explicitly. Classification is complete, while runtime/backend parity and implementation decisions remain separate gates.')
add('')
add(str(ROOT/'sqlpin-causes.json'))
(ROOT/'sqlpin-causes.md').write_text('\n'.join(md)+'\n')
print(json.dumps({'counts':counts,'json_bytes':(ROOT/'sqlpin-causes.json').stat().st_size,'markdown_bytes':(ROOT/'sqlpin-causes.md').stat().st_size,'decision_groups':len(decisions),'embedded_logs':len(log_contents),'scratch_removed':result['scratch_cleanup']['removed']},indent=2))
