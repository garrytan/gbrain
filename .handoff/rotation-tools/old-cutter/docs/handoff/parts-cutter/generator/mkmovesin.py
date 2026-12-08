#!/usr/bin/env python3
"""mkmovesin.py: writes moves-in.tsv and overrides-in.tsv for p16.py from the six agent reports' machine-readable maps.
Every row names its source agent in the why column. Nothing here is a judgement call except the ones in RULINGS below."""
import json, os, re, subprocess, sys
D = os.path.dirname(os.path.abspath(__file__)); W = '/var/tmp/trunk2/p16'
p15 = json.load(open(f'{D}/../p15/cut-plan.json')); files = p15['files']; hubs = p15['hubs']
env = dict(os.environ, PATH=os.path.expanduser('~/.bun/bin') + ':' + os.environ['PATH'], CUT_TYPESCRIPT='/var/tmp/trunk2/ms7/node_modules/typescript/lib/typescript.js')
UK = {}
def diffkeys(p):
    if p not in UK:
        out = subprocess.run(['bun', f'{D}/ukeys2.ts', 'b8820dcf10', 'e5bdba554e', p], capture_output=True, text=True, env=env, cwd=D, check=True)
        UK[p] = [k for _, k in json.loads(out.stdout)[p]]
    return UK[p]
rows = []; ov = []
def whole(p, to, why, a1=0): rows.append((p, 'whole', to, why, a1 or ''))
def unit(p, key, to, why): rows.append((p, key, to, why, ''))
def keys_of(p): return list(hubs[p]) if p in hubs else diffkeys(p)
def pref(p, pat, to, why, minimum=1):
    ks = [k for k in keys_of(p) if k == pat or k.startswith(pat)]
    assert len(ks) >= minimum, (p, pat)
    for k in ks: unit(p, k, to, why)
def jmap(f, p, why, sub=None, remap=None):
    m = json.load(open(f))
    if sub: m = m[sub]
    if p in m: m = m[p]
    for k, c in m.items(): unit(p, k, (remap or {}).get(c, c), why)
def override(cut, p, src, why):
    assert src == 'null' or os.path.isfile(src), src
    ov.append((cut, p, src, why))

# ---------------- A ----------------
for p in ['src/core/facts/purge-schema.ts', 'src/core/facts/insert-guard-schema.ts', 'src/core/guard-ledger-checks.ts']:
    whole(p, '5.1a', 'A: needed by the 5.1a schema/guard tests')
pref('src/core/pglite-fresh-schema.generated.ts', 'var:PGLITE_FRESH_SCHEMA_VERSION', '5.1a', 'A: generated schema unit')
pref('src/core/pglite-fresh-schema.generated.ts', 'var:PGLITE_FRESH_SCHEMA_TEMPLATE', '5.1a', 'A: generated schema unit')
pref('src/core/pglite-schema.generated.ts', 'var:PGLITE_SCHEMA_SQL_TEMPLATE', '5.1a', 'A/D: generated schema unit')
for n in ['pglite-engine-init-default', 'pglite-engine-init-fts-portuguese', 'pglite-engine-init-high-dims', 'pglite-schema-blob-default', 'pglite-schema-blob-fts-portuguese', 'pglite-schema-blob-high-dims', 'postgres-engine-init-default', 'postgres-engine-init-fts-portuguese', 'postgres-engine-init-high-dims']:
    whole(f'test/fixtures/goldens/catalog/{n}.json', '5.1c', 'A/D: catalog golden (G text)')
whole('test/fixtures/goldens/pglite-upgrade-replay/catalog-after-boot.json', '5.1c', 'A: catalog golden (G text)')
whole('test/migrations-golden.test.ts', '5.1c', 'A: G text')
pref('test/eval-contradictions/no-valid-until-write.test.ts', 'var:VALID_UNTIL_WRITE_ALLOWLIST / src/core/engine-sql/dream-cycle.ts', '5.1a', 'A')
pref('test/page-row-deleters-guard-6712.test.ts', 'var:REVIEWED / src/core/engine-sql/topology-store.ts / #shell', '5.1a', 'A')
pref('test/page-row-deleters-guard-6712.test.ts', 'var:REVIEWED / src/core/engine-sql/topology-store.ts / count', '5.1a', 'A')
pref('test/page-row-deleters-guard-6712.test.ts', 'var:REVIEWED / src/core/engine-sql/topology-store.ts / why', '5.1a', 'A')
pref('test/write-attribution-legacy.test.ts', 'call:describe:write attribution inventory / var:WRITER_METHODS', '5.1c', 'A')

# ---------------- B ----------------
B = f'{W}/B-work'
jmap(f'{B}/rb-hub.json', 'test/refresh-barrier-state-audit.test.ts', 'B: DECIDED rows land with their source file')
jmap(f'{B}/rrf-hub.json', 'test/remote-read-floor.test.ts', 'B: PLAIN rows land with their source file')
jmap(f'{B}/esr-hub.json', 'src/core/error-registry.ts', 'B: engine_swap_refused reasons 9.1, engine_swap_write_fenced 5.1a')
jmap(f'{B}/crr-hub.json', 'test/helpers/config-reader-registry.ts', 'B: config reads of 5.1a members')

# ---------------- C ----------------
C = f'{W}/work-C'
spec = json.load(open(f'{C}/spec-C.json'))
for p, m in spec['hubs'].items():
    for k, c in m.items(): unit(p, k, c, 'C: coverage family keys')
wm = dict(spec['hubify']['src/shadow/write-map.ts'])
wm['var:READ_ONLY_MEMBERS / selectProjectionWindowJobs'] = '5.1c'   # RULING: E's key to 5.1c (needed by persistence-consumer-idle tsc)
wm['var:READ_ONLY_MEMBERS / lockSourceForUpdate'] = '5.1a'          # SC (already C's value; asserted below)
assert spec['hubify']['src/shadow/write-map.ts']['var:READ_ONLY_MEMBERS / lockSourceForUpdate'] == '5.1a'
for k, c in wm.items(): unit('src/shadow/write-map.ts', k, c, 'C+E+SC: write-map member keys at their PGLiteEngine unit cut')
for k, c in spec['hubify']['test/decide-read-request-abort.test.ts'].items(): unit('test/decide-read-request-abort.test.ts', k, c, 'C')
# shadow-follow-seal: 4 settings-check keys -> 5.1c (C's assign.json substrings); every other differing key stays at the file's cut (9.2)
sfs = json.load(open(f'{C}/sfs.assign.json')); p = 'test/shadow-follow-seal.test.ts'
for k in diffkeys(p):
    for pat, c in sfs.items():
        if pat in k: unit(p, k, c, 'C: shadow-follow-seal settings check (G text; var:store and fakeReads stay 9.2)'); break
# sql-move-check: G's text does not fit any middle cut (C proposes a G edit). Per-cut override texts instead of a G edit.
for cut, f in [('5.1a', 'smc.5.1c.ts'), ('5.1g', 'smc.5.1g.ts'), ('8.3', 'smc.8.3.ts')]:
    override(cut, 'test/scripts/sql-move-check.test.ts', f'{C}/{f}', f'C: sql-move-check text per origin cut (a hub cannot split its for-loop); files cut stays 9.4 (G text)')
for n in ['sync-fence-trend-prefix-9646', 'migrate-search-path-best-effort.serial', 'fix-wave-4-integration', 'persistence-request-indexes', 'belief-ledger-purge-review', 'owner-widening-census-gst3058', 'fix-wave-4-journeys', 'sync-fenced-slices-gbra133', 'alias-source-cascade-5094']:
    whole(f'test/{n}.test.ts', '5.1c', 'C: G copy passes alone at 5.1c')
override('5.1a', 'test/sync-fence-trend-open-9646.test.ts', f'{C}/sync-fence-trend-open-9646.test.5.1a-6.7.ts', 'C: G text without the two wrappers typed from 6.8 members; files cut stays 7.4')
rows.append(('test/engine-parity/import-command.test.ts', '@unhub', '5.1i', 'C: un-hub, G text from 5.1i', ''))
override('5.1a', 'test/engine-parity/import-command.test.ts', f'{C}/import-command.test.5.1a-5.1h.ts', 'C: KNOWN_STOPS = replaceDerivedAliases, writeTextProjectionSeal until 5.1h')
override('5.1a', 'test/fixtures/fold-hook-noop-6712.json', f'{C}/fold.5.1c.json', 'C: golden for the 5.1a-5.1c statement text')

# ---------------- D ----------------
DW = f'{W}/D-work'
jmap(f'{DW}/patch-sqlcases4.json', 'test/helpers/postgres-engine-sql-cases.ts', 'D: sql-text cases of the PostgresEngine members that land at 5.1a', remap={'5.1c': '5.1a'})
jmap(f'{DW}/patch-takes.json', 'test/engine-parity/takes.test.ts', 'D')
jmap(f'{DW}/patch-factscycle.json', 'src/core/engine-sql/facts-cycle.ts', 'D')
unit('test/doctor.test.ts', 'call:describe:issue #972 — link_resolution_opportunity check / call:test:check is wired into runDoctor AND doctorReportRemote (source-grep)', '6.8', 'D: the check lands with the doctor member (6.8)')
# ---------------- E ----------------
EW = f'{W}/work-E'
E = json.load(open(f'{EW}/hubs-E.json'))
for p, m in E.items():
    for k, c in m.items(): unit(p, k, c, 'E')
whole('test/helpers/managed-atom-regressions.ts', '5.1c', 'E: G copy')
for n in ['backup-rust-preflight', 'managed-sync-page-fault-holds', 'migration-persistence-foreground-committed-index', 'page-purge-journal-timeout-6511', 'persistence-consumer-idle', 'persistence-diagnostics', 'persistence-import-batch', 'persistence-maintenance-yield', 'persistence-publication-deadline', 'persistence-receipt-operations', 'persistence-reconcile', 'persistence-recovery-scan-payload-10083', 'persistence-sync-checkpoint-validation', 'persistence-sync-holds', 'persistence-topology-recovery', 'sync-provenance-writers-8089']:
    whole(f'test/{n}.test.ts', '5.1c', 'E: G copy passes alone at 5.1c')
unit('src/core/pglite-engine.ts', 'class:PGLiteEngine / listPendingSegmentedProjections', '5.1c', 'E: persistence-consumer-idle tsc')
unit('src/core/pglite-engine.ts', 'class:PGLiteEngine / selectProjectionWindowJobs', '5.1c', 'E: persistence-consumer-idle tsc')
unit('test/engine-surface-coverage.test.ts', 'var:INTERFACE_METHODS / listPendingSegmentedProjections', '5.1c', 'E')
unit('test/engine-surface-coverage.test.ts', 'var:INTERFACE_METHODS / selectProjectionWindowJobs', '5.1c', 'E')
# unlisted differing units of these whole files land with E's earliest unit (the way E's tree was built: an absent key is included)
rows.append(('test/persistence-consumer-scheduling.test.ts', '@default', '5.1c', 'E', ''))
rows.append(('src/core/persistence/group-publish.ts', '@default', '5.1a', 'E', ''))
# ---------------- p16 integration (found at 5.1c) ----------------
# SC's whole write-capture.ts at 5.1a names 10 more bookkeeping members than master's shadow-follow-producer test lists; G's test unit says so.
unit('test/shadow-follow-producer.test.ts', 'call:describe:persistence-journal bookkeeping / call:test:the exempt members are exactly the named list; every other member the map does not cover still publishes invalid', '5.1a', 'p16int: SC write-capture.ts names the extra bookkeeping members')
# C's write-map split lands stampWorktreeHeartbeats (persistence_worktrees) at 5.1c; G's test names that family on the other line.
unit('test/engine-swap-cli.test.ts', 'call:describe:the swap report names each write type criterion 5 does not compare / call:test:every write family a non-pilot write is counted under is named, a pages or links key, or on the other line', '5.1c', 'p16int: write-map persistence_worktrees family lands at 5.1c')
# ---------------- shadowcap (Ember ruling EMBER-part5-shadowcap:1030-PST: write-capture.ts fix + 7 SQL exports into 5.1a-5.1c) ----------------
SCW = 'shadowcap'
whole('src/shadow/write-capture.ts', '5.1a', 'shadowcap: G text (SC dbg-S3 equals G)')
whole('src/core/engine-sql/publication-journal.ts', '5.1a', 'shadowcap: G text')
for k in ["var:ADVANCE_SYNC_CHECKPOINT_SQL / PINNED_SLUG_MODE_SQL", "var:ADVANCE_SYNC_CHECKPOINT_SQL / #shell"]: unit('src/core/engine-sql/sources.ts', k, '5.1a', 'shadowcap')
pref('src/core/engine-sql/sources.ts', "var:ADVANCE_SYNC_CHECKPOINT_SQL / h:renderFragment", '5.1a', 'shadowcap')
unit('src/core/engine-sql/takes.ts', 'var:DELETE_TAKE_ROWS_SQL', '5.1a', 'shadowcap')
unit('src/core/engine-sql/timeline.ts', 'var:REMOVE_TIMELINE_ROWS_SQL', '5.1a', 'shadowcap')
unit('src/core/engine-sql/timeline.ts', 'var:UPDATE_TIMELINE_DETAILS_SQL', '5.1a', 'shadowcap')
unit('src/core/engine-sql/trust-write-gate.ts', 'var:DELETE_STALE_PAGE_WRITE_GATE_RECEIPTS_SQL', '5.1a', 'shadowcap')
for k in ['var:REPLACE_WANTED_LINKS_DELETE_SQL', 'var:REPLACE_WANTED_LINKS_INSERT_SQL', 'function:replaceWantedLinkRows']: unit('src/core/engine-sql/wanted-links.ts', k, '5.1a', 'shadowcap')

# ---------------- overrides (agent texts; per-cut regenerated ones are added by regen.sh into overrides-regen.tsv) ----------------
def agent_file(tree, p): f = f'{W}/{tree}/{p}'; assert os.path.isfile(f), f; return f
for n in ['content-pglite-json', 'hot-checks-pglite-json', 'hot-checks-postgres-json', 'json-pglite-degraded', 'json-pglite-fresh', 'json-postgres-fresh']:
    override('5.1a', f'test/fixtures/goldens/doctor/{n}.json', agent_file('dbg-D', f'test/fixtures/goldens/doctor/{n}.json'), 'D: doctor golden for the 5.1a-5.1c tree')
override('5.1a', 'test/fixtures/goldens/rls-scope-inventory.json', agent_file('dbg-D', 'test/fixtures/goldens/rls-scope-inventory.json'), 'D (supersedes B): rls inventory regenerated at 5.1c')
for p in ['test/hybrid-arm-rethrow.test.ts', 'scripts/page-body-readers-baseline.tsv', 'docs/contracts/public-surface.json', 'docs/guides/engine-swap.md', 'docs/guides/error-codes.md', 'docs/reference/error-codes-catalog.md']:
    override('5.1a', p, agent_file('dbg-B', p), 'B: named addition for 5.1a-5.1c')
override('5.1a', 'test/helpers/shadow-write-compare-scenarios.ts', f'{W}/SC-work/scen-5.1c-override.ts', 'SC: master helper with G\'s 18 journal keys (line 1962)')
for p in ['test/fixtures/goldens/migrations/records.json', 'docs/architecture/system-of-record.md', 'docs/architecture/canonical-writers.tsv']:
    override('5.1c', p, agent_file('dbg-A', p), 'A: named addition for 5.1c')
# masterOnly files: D regenerated these on the 5.1c tree, C the coverage tsv, A's guard row for the unit-arms lane
for p in ['exports/runtime', 'exports/error-codes', 'exports/types', 'sql-text/_classification', 'sql-text/_driver', 'sql-text/facts', 'sql-text/sources']:
    override('5.1c', f'test/fixtures/goldens/{p}.json', agent_file('dbg-D', f'test/fixtures/goldens/{p}.json'), 'D: masterOnly golden regenerated on the 5.1c tree')
override('5.1c', 'test/engine-parity/coverage.tsv', f'{W}/work-C/coverage.tsv.at-5.1c', 'C: coverage tsv at 5.1c')
override('5.1a', 'test/postgres-unit-arms.txt', agent_file('dbg-A', 'test/postgres-unit-arms.txt'), 'A: guard row for the belief-ledger-fingerprint-v3 postgres arm')
override('PR-B', '.github/workflows/rust-engine.yml', f'{W}/int/ov-src/rust-engine.yml', 'p16int/B: masterOnly rust-engine.yml scope step carries the inert "part":"1/1" field on the linux cell (ci-runner-routing); macOS cells and all jobs unchanged')
# regen stage output (per cut, produced by int/regen.sh from the cut trees): supersedes an agent text for the same cut and path
RG = f'{W}/int/regen-in.tsv'
if os.path.isfile(RG):
    for line in open(RG).read().splitlines():
        cut, p, src, why = line.split('\t')
        ov[:] = [o for o in ov if not (o[0] == cut and o[1] == p)]
        override(cut, p, src, why)
# these overrides end by themselves when the file's own cut lands (files 9.4 / 7.4 / 5.1i via @unhub)
CHAINED = {'.github/workflows/rust-engine.yml', 'test/scripts/sql-move-check.test.ts', 'test/sync-fence-trend-open-9646.test.ts', 'test/engine-parity/import-command.test.ts'}
# every other override ends at 5.1d (null): the texts were proven on 5.1a-5.1c only. sql-move-check keeps its own chain
# (5.1a text -> 5.1g text -> 8.3 text -> files cut 9.4 lands G's copy), so it gets no null.
for p in sorted({p for cut, p, src, why in ov if p not in CHAINED}):
    ov.append(('5.1d', p, 'null', 'override proven on 5.1a-5.1c only; from 5.1d the p15 rules apply again'))
enc = lambda r: (r[0], r[1] if r[1] in ('whole', '@unhub', '@default') else json.dumps(r[1]), *r[2:])   # unit keys can hold tabs and newlines
open(f'{D}/moves-in.tsv', 'w').write('\n'.join('\t'.join(str(x) for x in enc(r)) for r in rows) + '\n')
open(f'{D}/overrides-in.tsv', 'w').write('\n'.join('\t'.join(r) for r in ov) + '\n')
print(len(rows), 'move rows', len(ov), 'override rows')
