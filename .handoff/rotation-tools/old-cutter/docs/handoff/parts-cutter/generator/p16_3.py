#!/usr/bin/env python3
"""p16_3.py: plan revision p16.3 = plan p16.2 + the text overrides below (coordinator rulings
EMBER-5.1c-p16-done:1705-PST and EMBER-p16.3-scope:1705-PST).

Run from the repository root after p16_2.py:
  python3 docs/handoff/parts-cutter/generator/p16_3.py
Master's copies of a few generated texts, goldens and tests count or probe what a cut already changed (an error code, a
test-suite shape, a gauge acquire, a request index, SQL text). Each row below gives the text that path has FROM that cut
on. 'G' means the merged head's blob; 'regen' means the text the path's own generator writes in that cut's tree (the
.blob file under overrides/<cut>/ is that output, committed; `count-check.tsv` re-runs the generators read-only on any
cut). A regenerated text repeats only where it changes. An override ends at the path's files cut (G's copy lands);
scripts/structural-suites.tsv is masterOnly, so its rows run to the end and its 9.4 row is G's text.
Seven file placement changes, two test fixtures and five docs (no unit, no A1 line): the gauge golden acquires-by-case.json
moves from 5.1i to 9.4, the cut of the test that reads it, so the per-cut goldens can run up to G's text (the cut writes
G's text from 8.3 on); five behavior-change notices move to the cut of the changelog.d fragment with their marker; the CLI golden
help-and-errors.json moves from 5.1i to 9.3, the first cut where G's text is fresh.
Idempotent.
"""
import json, os, subprocess

D = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
PS, CR, SS = 'docs/contracts/public-surface.json', 'docs/CLI_REFERENCE.md', 'scripts/structural-suites.tsv'
ACQ, GT = 'test/fixtures/goldens/postgres-engine-gauge/acquires-by-case.json', 'test/postgres-engine-gauge-golden.test.ts'
RI, CP = 'test/e2e/persistence-request-indexes-postgres.test.ts', 'test/e2e/persistence-claim-committed-probe-7649-postgres.test.ts'
HX = 'test/engine-parity/hidden-exact-identity.test.ts'
GEN = {PS: 'bun scripts/build-public-surface.ts', CR: 'bun run build:cli-reference', SS: 'bun scripts/classify-tests.ts',
       ACQ: f'GBRAIN_TEST_UPDATE_GOLDENS=1 bun test {GT}'}
BC = 'behavior-changes.d/'
MOVES = [(ACQ, '5.1i', '9.4'),
         # behavior-change notices land with the changelog.d fragment that carries their marker (build-behavior-changes.ts --check)
         (BC + 'engine_swap_write_count_marked.md', '5.4', '9.1'),  # marker in changelog.d/shadow-lane-write-count.md (9.1)
         (BC + 'read_commands_missing_store_rust.md', '9.4', '5.4'),  # marker in changelog.d/read-commands-missing-store-rust.md (5.4)
         (BC + 'derived_alias_frontmatter_row_lane6.md', '7.5', '9.4'),  # marker in changelog.d/rust-engine-lane6-output-gaps.md (9.4)
         (BC + 'search_coverage_exact_capped_count.md', '8.5', '9.4'),  # marker in changelog.d/rust-engine-capped-count-exact.md (9.4)
         (BC + 'engine_swap_run_s5b.md', '9.4', '9.1'),  # marker in changelog.d/vorflux-engine-swap-run.md (9.1)
         # the CLI golden: G's text is fresh only from 9.3; master's text is what `regen:all --goldens` writes at 5.1i..9.2
         ('test/fixtures/goldens/cli/help-and-errors.json', '5.1i', '9.3')]
ROWS = [
    # cut, path, 'G' | 'regen', why
    ('5.1c', CR, 'regen', 'error-code count 962 and the new code, from the regenerated public-surface.json'),
    ('5.1c', SS, 'regen', "sql-move-check reads 3 files with readFileSync in the cut's copy (master's row says 4)"),
    ('5.1c', ACQ, 'regen', 'the W1 adapter adds 16 gauge acquire lines'),
    ('5.1c', RI, 'G', 'the cut builds a 12th request index; master text expects 11 (G text 7/0 on Postgres)'),
    ('5.1c', CP, 'G', 'the claim-committed probe reads the 12th request index (G text 5/0 on Postgres)'),
    ('5.1c', HX, 'G', 'test-copy placement fix: G text passes on the Rust arm (gcopy 0/13/0)'),
    ('5.1d', PS, 'regen', 'replaces the null entry: the 5.1a text (error code engine_swap_write_fenced) still matches the code at every later cut'),
    ('5.1e', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('5.1f', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('5.1g', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('5.1h', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('5.1i', SS, 'regen', 'test-suite shape changes with the cut'),
    ('5.2', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('5.4', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('5.6', SS, 'regen', 'test-suite shape changes with the cut'),
    ('5.6', GT, 'G', 'the cut reads tags with SELECT DISTINCT tag COLLATE "C"; master text waits for the old SQL (sequence case hangs)'),
    ('5.8', SS, 'regen', 'test-suite shape changes with the cut'),
    ('5.8', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('6.3', SS, 'regen', 'test-suite shape changes with the cut'),
    ('6.3', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('6.4', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('6.7', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('6.8', SS, 'regen', 'test-suite shape changes with the cut'),
    ('7.3', SS, 'regen', 'test-suite shape changes with the cut'),
    ('7.3', ACQ, 'regen', 'gauge acquires change with the cut'),
    ('8.3', SS, 'regen', 'test-suite shape changes with the cut'),
    ('8.3', ACQ, 'G', 'the regenerated golden equals G text from this cut on'),
    ('8.6', SS, 'regen', 'test-suite shape changes with the cut'),
    ('8.7', SS, 'regen', 'test-suite shape changes with the cut'),
    ('9.2', SS, 'regen', 'test-suite shape changes with the cut'),
    ('9.3', SS, 'regen', 'test-suite shape changes with the cut'),
    ('9.4', SS, 'G', 'masterOnly path: G text from the last cut on'),
]

def git(*a, inp=None):
    return subprocess.run(['git', *a], input=inp, capture_output=True, text=True, check=True).stdout.strip()

plan_path = os.path.join(D, 'cut-plan.json')
plan = json.load(open(plan_path))
tsv_path = os.path.join(D, 'overrides.tsv')
tsv = open(tsv_path).read().rstrip('\n').split('\n')
for path, old, new in MOVES:
    assert plan['files'][path] in (old, new), (path, plan['files'][path])
    plan['files'][path] = new
assert SS in plan['masterOnly']
merged = plan['merged']
for cut, path, kind, why in ROWS:
    assert cut in plan['prs'], cut
    fp = plan['files'].get(path)
    assert fp is None or plan['prs'].index(cut) < plan['prs'].index(fp), (cut, path, fp)
    if kind == 'G':
        blob, src = git('rev-parse', f'{merged}:{path}'), f'G {merged[:10]}'
    else:
        dst = os.path.join(D, 'overrides', cut, path + '.blob')
        assert os.path.exists(dst), dst  # committed generator output at that cut
        blob, src = git('hash-object', '-w', '--no-filters', dst), f'{GEN[path]} at cut {cut} (p16.3)'
    if plan.setdefault('overrides', {}).setdefault(cut, {}).get(path) == blob:
        continue
    plan['overrides'][cut][path] = blob
    tsv = [r for r in tsv if not r.startswith(f'{cut}\t{path}\t')]
    tsv.append(f'{cut}\t{path}\t{blob}\t{src}\tp16.3: {why}')
    print(f'override {cut} {path} -> {blob}')
# generator/p16_3-regen.tsv: every other generated artifact and contract golden `bun run regen:all --goldens` rewrites in a
# cut's tree (status page, error-code docs, generated registries, export and SQL-text goldens, llms-full.txt). Derived from
# a sweep of every cut 5.1c..C1-proof on this plan: a row where the regenerated text differs from what the cut writes,
# null where the cut's own text is fresh again. The blob is overrides/<cut>/<path>.blob.
for line in open(os.path.join(D, 'generator', 'p16_3-regen.tsv')).read().split('\n')[1:]:
    if not line:
        continue
    cut, path, want = line.split('\t')
    assert cut in plan['prs'], cut
    fp = plan['files'].get(path)
    assert fp is None or plan['prs'].index(cut) < plan['prs'].index(fp), (cut, path, fp)
    if want == 'null':
        blob, src, why = None, '-', 'p16.3: the cut writes a fresh text again (regen:all --goldens leaves it unchanged)'
    else:
        dst = os.path.join(D, 'overrides', cut, path + '.blob')
        blob = git('hash-object', '-w', '--no-filters', dst)
        assert blob == want, (cut, path, blob, want)
        src, why = f'bun run regen:all --goldens at cut {cut} (p16.3)', 'p16.3: generated text the cut changes'
    ovs = plan.setdefault('overrides', {}).setdefault(cut, {})
    if path in ovs and ovs[path] == blob:
        continue
    ovs[path] = blob
    tsv = [r for r in tsv if not r.startswith(f'{cut}\t{path}\t')]
    tsv.append(f'{cut}\t{path}\t{blob or "null"}\t{src}\t{why}')
    print(f'override {cut} {path} -> {blob}')
json.dump(plan, open(plan_path, 'w'), indent=0, sort_keys=True)
open(tsv_path, 'w').write('\n'.join(tsv) + '\n')
