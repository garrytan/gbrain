#!/usr/bin/env python3
"""Place the macOS Rust-addon CI split in part cuts, reproducibly.

Run from the repository root:
  python3 docs/handoff/parts-cutter/generator/p17_ci.py

This is deliberately a plan-only generator. It moves the split helper, its
routing guard, and its direct helper-test units from PR-B to 5.1a, removes
PR-B when that leaves no residue, and writes cumulative full-file overrides.
Each workflow snapshot comes from 4ba7ad3221 and removes only pool lanes whose
explicit test input is not present in that cut. The matching workflow-test
snapshot checks the available named-lane set without pretending that later
inputs exist. At 9.4 it returns to the exact merged test text.
"""
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
CUTTER = ROOT / 'docs/handoff/parts-cutter'
PLAN_PATH = CUTTER / 'cut-plan.json'
OVERRIDES_TSV = CUTTER / 'overrides.tsv'
SPLIT_SHA = '4ba7ad3221'
FIRST = '5.1a'
WORKFLOW = '.github/workflows/rust-engine.yml'
ADDON_TEST = 'test/scripts/rust-engine-addon-shards-workflow.test.ts'
STRUCTURAL = 'scripts/structural-suites.tsv'
WEIGHTS = 'scripts/rust-engine-pool-weights.tsv'
DOCS = 'docs/TESTING.md'
ROUTING_TEST = 'test/scripts/ci-runner-routing.test.ts'
SPLITTER = 'scripts/rust-engine-pool-split.ts'


def git(*args: str) -> str:
    return subprocess.run(['git', *args], cwd=ROOT, check=True, text=True,
                          stdout=subprocess.PIPE).stdout


def source(rev: str, path: str) -> str:
    return git('show', f'{rev}:{path}')


def write_blob(cut: str, path: str, text: str) -> str:
    output = CUTTER / 'overrides' / cut / f'{path}.blob'
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(text)
    return git('hash-object', '-w', '--no-filters', str(output)).strip()


def in_master(plan: dict, path: str) -> bool:
    return subprocess.run(['git', 'cat-file', '-e', f"{plan['master']}:{path}"],
                          cwd=ROOT).returncode == 0


def available(plan: dict, index: dict[str, int], path: str, cut: str) -> bool:
    """Whether this cut contains the plan's intended version of a file."""
    # A path may be present on master but still be deliberately re-placed later.
    # Consult the plan before its master presence, otherwise a later test version
    # would leak into an early workflow lane.
    if path in plan['files']:
        return index[plan['files'][path]] <= index[cut]
    if path in plan['hubs']:
        return any(index[placement] <= index[cut] for placement in plan['hubs'][path].values())
    return in_master(plan, path)


def lane_inputs(workflow: str) -> dict[str, list[str]]:
    rows: dict[str, list[str]] = {}
    for line in workflow.splitlines():
        match = re.match(r'\s*lane ([^ ]+) "(.*)"', line)
        if match:
            rows[match.group(1)] = re.findall(r'test/[A-Za-z0-9_./-]+\.test\.ts', match.group(2))
    return rows


RECEIPT_BY_LANE = {
    'owner-client-writes': 'rust-store', 'owner-notsent-rerun': 'rust-store',
    'apply-migrations-rust-owner': 'rust-store', 'apply-migrations-rust-swap': 'rust-store',
    'apply-migrations-rust-client-conflict': 'rust-store', 'apply-migrations-rust-skill-adoption': 'rust-store',
    'write-compare': 'rust-store', 'cli-parity': 'rust-cli', 'source-target': 'rust-cli',
    'private-reads': 'rust-private-reads', 'transaction-gate': 'rust-store',
    'transaction-lifetime': 'rust-store', 'derived-links-on-clone': 'rust-store',
    'spelling-probe-purge': 'rust-store', 'seed-gap-gate': 'rust-store',
    'drill-addon': 'rust-store', 'writer-seed': 'rust-store', 'withdrawn-lead': 'rust-store',
    'write-drain': 'rust-store',
}
RECEIPT_STEPS = {
    'rust-store': 'Fail the withdrawn-lead lane when no test ran',
    'rust-private-reads': 'Fail the private-reads lane when no test ran',
    'rust-cli': 'Fail the CLI parity lane when no test ran',
}


def receipt_tags(enabled: dict[str, list[str]]) -> list[str]:
    return sorted({RECEIPT_BY_LANE[name] for name in enabled if name in RECEIPT_BY_LANE})


def workflow_for(plan: dict, index: dict[str, int], cut: str, workflow: str, enabled: dict[str, list[str]]) -> str:
    """Keep only available test references while preserving present semantics."""
    receipts = receipt_tags(enabled)
    skipped_steps = {RECEIPT_STEPS[tag] for tag in RECEIPT_STEPS if tag not in receipts}
    explicit_test_path = re.compile(r"^(\s*-\s*')(?P<path>test/[A-Za-z0-9_./-]+\.test\.ts)('\s*)$")
    out = []
    skip_step = False
    for line in workflow.splitlines(keepends=True):
        step = re.match(r'      - name: (.*)\n?$', line)
        if step:
            skip_step = step.group(1) in skipped_steps
        if skip_step:
            continue
        if line.strip() == 'for tag in rust-store rust-private-reads rust-cli; do':
            out.append('          for tag in ' + ' '.join(receipts) + '; do\n')
            continue
        # Keep a trigger path precisely when that exact test input exists in the
        # cut. Wildcard triggers deliberately remain: they keep their original
        # semantics for all present files without naming a missing one.
        trigger = explicit_test_path.match(line)
        if trigger and not available(plan, index, trigger.group('path'), cut):
            continue
        match = re.match(r'(\s*lane ([^ ]+) ")(.*)("\s*(?:#.*)?\n?)$', line)
        if not match:
            out.append(line)
            continue
        prefix, name, command, suffix = match.groups()
        files = re.findall(r'test/[A-Za-z0-9_./-]+\.test\.ts', command)
        if name not in enabled:
            continue
        # Dynamic parity lanes discover only the cut tree's files and stay intact.
        if files:
            keep = set(enabled[name])
            command = re.sub(r' ?test/[A-Za-z0-9_./-]+\.test\.ts',
                             lambda item: item.group(0) if item.group(0).strip() in keep else '', command)
        out.append(prefix + command + suffix)
    rendered = ''.join(out)
    # docs-repo-paths validates every literal test path in a workflow, including
    # comments and non-pool jobs. Remove only literals whose planned input is
    # absent; paths that exist retain their original trigger/run semantics.
    for path in sorted(set(re.findall(r'test/[A-Za-z0-9_./-]+\.test\.ts', rendered)), key=len, reverse=True):
        if not available(plan, index, path, cut):
            rendered = rendered.replace(path, '')
    return rendered


def helper_cases(test_source: str) -> str:
    marker = "describe('scripts/rust-engine-pool-split.ts', () => {"
    start = test_source.index(marker)
    return test_source[start:]


def guard_source(final_test: str, enabled: dict[str, list[str]]) -> str:
    """Derive a partial guard from the exact merged guard, not a weaker rewrite.

    The only changes are inventories whose tests have not arrived in this cut:
    absent special lanes/files, receipt tags, and helper-test placement. Every
    matrix, timeout, cache, artifact, log-retention, and partition assertion is
    otherwise the merged source text.
    """
    names = set(enabled)
    files = {path for paths in enabled.values() for path in paths}
    receipts = receipt_tags(enabled)
    source = final_test
    source = source.replace("const poolLanes = (part = '1/1') => poolRun(part).lanes;", """const AVAILABLE_LANES = new Set(%r);
const AVAILABLE_FILES = new Set(%r);
const poolLanes = (part = '1/1') => poolRun(part).lanes;""" % (sorted(names), sorted(files)))
    source = source.replace("  ];\n\n  test('every test the halves ran", "  ].filter(([name]) => AVAILABLE_LANES.has(name));\n\n  test('every test the halves ran")
    source = source.replace("for (const name of ['engine-swap-kill', 'engine-swap-run-1of3', 'engine-swap-run-2of3', 'engine-swap-run-3of3', 'managed-holds', 'store']) {", "for (const name of ['engine-swap-kill', 'engine-swap-run-1of3', 'engine-swap-run-2of3', 'engine-swap-run-3of3', 'managed-holds', 'store'].filter(name => AVAILABLE_LANES.has(name))) {")
    source = source.replace("for (const name of ['token-member-parity', 'mcp-receipts', 'addon-install']) {", "for (const name of ['token-member-parity', 'mcp-receipts', 'addon-install'].filter(name => AVAILABLE_LANES.has(name))) {")
    source = source.replace("for (const name of ['parity-reads-privacy', 'parity-snapshot-body-generation']) {", "for (const name of ['parity-reads-privacy', 'parity-snapshot-body-generation'].filter(name => order.includes(name))) {")
    source = source.replace("expect(new Set(whole).size).toBeGreaterThan(500);", "expect(new Set(whole).size).toBeGreaterThan(0);")
    source = source.replace("for (const file of ['rust-engine-store', 'rust-engine-shell', 'rust-engine-differential', 'rust-engine-store-snapshot']) {", "for (const file of ['rust-engine-store', 'rust-engine-shell', 'rust-engine-differential', 'rust-engine-store-snapshot'].filter(file => AVAILABLE_FILES.has(`test/${file}.test.ts`))) {")
    source = source.replace("    const holds = lanes.find(l => l.name === 'managed-holds')!.cmd;\n    for (const file of ['rust-managed-hold', 'rust-managed-recovery-hold', 'rust-skill-activation-serialized']) {\n      expect(holds).toContain(`test/${file}.test.ts`);\n    }", """    if (AVAILABLE_LANES.has('managed-holds')) {
      const holds = lanes.find(l => l.name === 'managed-holds')!.cmd;
      for (const file of ['rust-managed-hold', 'rust-managed-recovery-hold', 'rust-skill-activation-serialized'].filter(file => AVAILABLE_FILES.has(`test/${file}.test.ts`))) {
        expect(holds).toContain(`test/${file}.test.ts`);
      }
    }""")
    source = source.replace("const read = steps.map(s => s.run ?? '').filter(r => r.includes('scripts/require-executed-tests.ts')).map(r => r.trim().split(/\\s+/).pop());\n    expect(read.sort()).toEqual(['rust-cli', 'rust-private-reads', 'rust-store']);", "const read = steps.map(s => s.run ?? '').filter(r => r.includes('scripts/require-executed-tests.ts')).map(r => r.trim().split(/\\s+/).pop());\n    expect(read.sort()).toEqual(RECEIPT_TAGS);")
    source = source.replace("expect([...used].sort()).toEqual(['rust-cli', 'rust-private-reads', 'rust-store']);", "expect([...used].sort()).toEqual(RECEIPT_TAGS);")
    source = source.replace("const RECEIPT_TAGS = ['rust-cli', 'rust-private-reads', 'rust-store'];", "const RECEIPT_TAGS = %r;" % receipts)
    source = source.replace("      const without = pool.run!.split('\\n').filter(l => !l.trimStart().startsWith('lane private-reads ')).join('\\n');\n      expect(without).not.toBe(pool.run!);\n      expect(text('1/2', without)).toContain('::error::No lane of the pool holds a rust-private-reads receipt');\n      expect(text('1/2', without)).not.toContain('pool wall time');", "      if (RECEIPT_TAGS.includes('rust-private-reads')) {\n        const without = pool.run!.split('\\n').filter(l => !l.trimStart().startsWith('lane private-reads ')).join('\\n');\n        expect(without).not.toBe(pool.run!);\n        expect(text('1/2', without)).toContain('::error::No lane of the pool holds a rust-private-reads receipt');\n        expect(text('1/2', without)).not.toContain('pool wall time');\n      }")
    source = source.replace("    const checks: [string, string][] = [", "    const checks: [string, string][] = [")
    source = source.replace("    ];\n    expect(pool.id).toBe('pool');\n    for (const [name, tag] of checks)", "    ].filter(([, tag]) => RECEIPT_TAGS.includes(tag));\n    expect(pool.id).toBe('pool');\n    for (const [name, tag] of checks)")
    # Remove only no-test-ran check steps with no lane holding their receipt.
    for tag, label in RECEIPT_STEPS.items():
        if tag not in receipts:
            source = re.sub(r"      - name: " + re.escape(label) + r"\n.*?(?=      - name:|\n\s*}\n)", '', source, flags=re.S)
            source = re.sub(r"\s*\['" + re.escape(label) + r"', '" + re.escape(tag) + r"'\],", '', source)
    # The pool's complete-partition guard remains, scoped to receipt types that
    # exist in this cut instead of requiring a future lane.
    source = source.replace('for tag in rust-store rust-private-reads rust-cli; do', 'for tag in ' + ' '.join(receipts) + '; do')
    assert "timeout-minutes']).toBe(55)" in source
    assert "failure() || cancelled()" in source
    assert "within 2 percent" in source
    assert "assignParts" in source
    return "// Generated by docs/handoff/parts-cutter/generator/p17_ci.py from the exact merged guard; only unavailable lane inventories are adjusted.\n" + source


# The audit's approved placement timeline. A tuple is the final lane input(s)
# that are available at that point; later rows extend a lane only with inputs
# that have arrived. Dynamic parity lanes are not listed because their workflow
# loop discovers the cut tree's files.
LANE_ADDITIONS = {
    '5.1a': {
        'transaction-gate': ('test/rust-engine-transaction-gate.test.ts',),
        'store': ('test/rust-engine-store-snapshot.test.ts',),
        'drill-addon': ('test/shadow-drill-addon.test.ts',),
        'writer-seed': ('test/shadow-writer-seed.test.ts',),
        'write-drain': ('test/rust-engine-write-drain.test.ts',),
        'addon-install': ('test/rust-engine-addon-install.test.ts',),
    },
    '5.7': {'token-member-parity': ('test/token-member-cli-parity.serial.test.ts',)},
    '7.3': {'spelling-probe-purge': ('test/rust-engine-spelling-probe-purge.test.ts',)},
    '8.1': {'derived-links-on-clone': ('test/rust-engine-derived-links-on-clone.test.ts',)},
    '8.3': {'managed-holds': ('test/rust-managed-hold.test.ts',)},
    '8.5': {'mcp-receipts': ('test/rust-mcp-receipts.serial.test.ts',)},
    '8.6': {
        'store': ('test/rust-engine-store.test.ts', 'test/rust-engine-shell.test.ts'),
        'write-path-arm': ('test/rust-engine-admission-and-derived-links.test.ts', 'test/rust-embedding-install-column.test.ts'),
        'managed-holds': ('test/rust-managed-recovery-hold.test.ts',),
    },
    '8.7': {
        'apply-migrations-rust-owner': ('test/apply-migrations-rust-owner.serial.test.ts',),
        'apply-migrations-rust-swap': ('test/apply-migrations-rust-swap.serial.test.ts',),
        'apply-migrations-rust-client-conflict': ('test/apply-migrations-rust-client-conflict.serial.test.ts',),
        'apply-migrations-rust-skill-adoption': ('test/apply-migrations-rust-skill-adoption.serial.test.ts',),
        'transaction-lifetime': ('test/rust-engine-transaction-lifetime.test.ts',),
        'managed-holds': ('test/rust-skill-activation-serialized.test.ts',),
    },
    '9.1': {
        'write-compare': ('test/shadow-write-compare.test.ts',),
        'seed-gap-gate': ('test/rust-seed-gap-gate-rederive-guest.test.ts',),
    },
    '9.2': {
        'engine-swap-kill': ('test/engine-swap-kill.serial.test.ts',),
        'engine-swap-run-1of3': ('test/engine-swap-run.serial.test.ts',),
        'engine-swap-run-2of3': ('test/engine-swap-run.serial.test.ts',),
        'engine-swap-run-3of3': ('test/engine-swap-run.serial.test.ts',),
        'cli-parity': ('test/rust-cli-parity.serial.test.ts',),
        'private-reads': ('test/rust-engine-private-reads.test.ts',),
    },
    '9.3': {
        'owner-client-writes': ('test/rust-owner-client-writes.serial.test.ts',),
        'owner-notsent-rerun': ('test/rust-owner-notsent-rerun.serial.test.ts',),
        'source-target': ('test/rust-cli-source-target.test.ts',),
        'raw-read-refusal': ('test/rust-raw-read-refusal.serial.test.ts',),
    },
    '9.4': {
        'withdrawn-lead': ('test/rust-engine-withdrawn-lead.test.ts',),
        'store': ('test/rust-engine-differential.test.ts',),
        'write-path-arm': ('test/rust-receipt-compaction-refusal.test.ts',),
    },
}


def main() -> None:
    plan = json.loads(PLAN_PATH.read_text())
    addon_hub = plan['hubs'][ADDON_TEST]
    if 'PR-B' in plan['prs']:
        assert plan['prs'][1] == 'PR-B', 'expected the pre-p17 PR-B placement'
        assert plan['files'][SPLITTER] == 'PR-B'
        assert plan['files'][ROUTING_TEST] == 'PR-B'
        prb_units = [key for key, cut in addon_hub.items() if cut == 'PR-B']
        assert len(prb_units) == 5, f'expected five PR-B helper units, got {len(prb_units)}'
        assert all(key.startswith('call:describe:scripts/rust-engine-pool-split.ts /') for key in prb_units)

        # Move the implementation, caller guard, and directly importing helper suite together.
        plan['files'][SPLITTER] = FIRST
        plan['files'][ROUTING_TEST] = FIRST
        for key in prb_units:
            addon_hub[key] = FIRST

        # The generator's overrides are full-file snapshots. Remove the p16 legacy state first.
        assert WORKFLOW in plan.get('overrides', {}).get('PR-B', {}), 'missing legacy PR-B workflow override'
        del plan['overrides']['PR-B'][WORKFLOW]
        if not plan['overrides']['PR-B']:
            del plan['overrides']['PR-B']
        plan['prs'].remove('PR-B')
    else:
        assert plan['files'][SPLITTER] == FIRST
        assert plan['files'][ROUTING_TEST] == FIRST
        prb_units = [key for key, cut in addon_hub.items() if cut == FIRST and key.startswith('call:describe:scripts/rust-engine-pool-split.ts /')]
        assert len(prb_units) == 5, 'expected the already-placed five helper units'
    assert 'PR-B' not in plan['files'].values()
    assert not any('PR-B' in hub.values() for hub in plan['hubs'].values())

    # Keep the graph/placement ledgers coherent for consumers that inspect them alongside cut-plan.json.
    placement_path = CUTTER / 'placement.json'
    if placement_path.exists():
        placement = json.loads(placement_path.read_text())
        placement['pr_of'] = {node: (FIRST if cut == 'PR-B' else cut) for node, cut in placement['pr_of'].items()}
        placement_path.write_text(json.dumps(placement, separators=(',', ':')))

    index = {cut: i for i, cut in enumerate(plan['prs'])}
    workflow = source(SPLIT_SHA, WORKFLOW)
    inputs = lane_inputs(workflow)
    assert inputs, 'could not find named pool lanes'
    final_test = source(plan['merged'], ADDON_TEST)

    current_ledger = [line.split('\t') for line in OVERRIDES_TSV.read_text().splitlines()[1:] if line]

    def own_ledger(cut: str, path: str) -> list[list[str]]:
        return [row for row in current_ledger if row[0] == cut and row[1] == path and row[-1].startswith('p17 CI split:')]

    def set_generated(cut: str, path: str, blob: str) -> None:
        current = plan.setdefault('overrides', {}).setdefault(cut, {}).get(path)
        if current is None:
            plan['overrides'][cut][path] = blob
            return
        # A p17 rerun may replace its prior generated snapshot. Any other
        # pre-existing override is p16.4/upstream state and must be resolved by
        # its owner, never erased by this generator.
        if current == blob:
            return
        assert own_ledger(cut, path), f'conflicting plan override: {cut} {path}'
        plan['overrides'][cut][path] = blob

    rows: list[tuple[str, str, str, str, str]] = []
    enabled: dict[str, list[str]] = {name: [] for name, files in inputs.items() if not files}
    previous: dict[str, list[str]] | None = None
    for cut in plan['prs'][index[FIRST]:]:
        for lane, additions in LANE_ADDITIONS.get(cut, {}).items():
            assert lane in inputs, (cut, lane)
            # The audit table is a placement proposal, never a licence to point
            # a workflow at a file the actual plan has not introduced.
            missing = [path for path in additions if not available(plan, index, path, cut)]
            assert not missing, (cut, lane, missing)
            enabled.setdefault(lane, [])
            for path in additions:
                if path not in enabled[lane]:
                    enabled[lane].append(path)
        if enabled == previous:
            continue
        names = sorted(enabled)
        workflow_blob = write_blob(cut, WORKFLOW, workflow_for(plan, index, cut, workflow, enabled))
        test_blob = write_blob(cut, ADDON_TEST, final_test if cut == '9.4' else guard_source(final_test, enabled))
        set_generated(cut, WORKFLOW, workflow_blob)
        set_generated(cut, ADDON_TEST, test_blob)
        rows.extend([
            (cut, WORKFLOW, workflow_blob, f'generator/p17_ci.py ({SPLIT_SHA})', 'p17 CI split: cumulative lanes whose complete explicit test inputs exist in this cut'),
            (cut, ADDON_TEST, test_blob, 'generator/p17_ci.py', 'p17 CI split: partial-cut guard for this exact workflow lane set'),
        ])
        previous = {lane: list(files) for lane, files in enabled.items()}

    # These masterOnly artifacts are introduced at the first cut with the split machinery.
    # Structural suites are generated by the p16.4 owner, so p17 deliberately
    # does not overwrite their per-cut snapshots with a copied final table.
    for path, rev, why in [
        (DOCS, '267d3da114', 'p17 CI split: documented Bun batching from the first split cut'),
        (WEIGHTS, SPLIT_SHA, 'p17 CI split: final deterministic weights are harmless for lanes not yet present'),
    ]:
        blob = write_blob(FIRST, path, source(rev, path))
        set_generated(FIRST, path, blob)
        rows.append((FIRST, path, blob, f'{rev}:{path}', why))

    # At 9.4 every named input exists, so write the exact merged workflow test
    # instead of a partial guard. It was generated in the loop above only when
    # the final plan omitted an expected input; in that case fail rather than
    # overwrite a possible upstream 9.4 override.
    final_blob = write_blob('9.4', ADDON_TEST, final_test)
    existing_final = plan['overrides'].setdefault('9.4', {}).get(ADDON_TEST)
    if existing_final != final_blob:
        assert existing_final is None, '9.4 did not reach the exact merged addon workflow guard'
        plan['overrides']['9.4'][ADDON_TEST] = final_blob
    rows = [row for row in rows if not (row[0] == '9.4' and row[1] == ADDON_TEST)]
    rows.append(('9.4', ADDON_TEST, final_blob, f"G {plan['merged'][:10]}", 'p17 CI split: all named lane inputs are present; restore the exact merged guard'))

    json.dump(plan, PLAN_PATH.open('w'), indent=0, sort_keys=True)

    current = [line for line in OVERRIDES_TSV.read_text().splitlines() if line]
    head = current[0]
    wanted = {(cut, path): row for row in rows for cut, path, *_ in [row]}
    kept: list[str] = []
    for line in current[1:]:
        fields = line.split('\t')
        key = (fields[0], fields[1])
        if key == ('PR-B', WORKFLOW):
            # This is the legacy row being replaced by p17's first snapshot.
            continue
        if key in wanted and fields[-1].startswith('p17 CI split:'):
            continue
        if key in wanted:
            raise AssertionError(f'conflicting ledger row: {fields[0]} {fields[1]}')
        kept.append(line)
    kept.extend('\t'.join(row) for row in rows)
    OVERRIDES_TSV.write_text('\n'.join([head, *kept]) + '\n')

    old_prb = CUTTER / 'overrides' / 'PR-B' / WORKFLOW.lstrip('/')
    if old_prb.exists():
        old_prb.unlink()
        for parent in [old_prb.parent, old_prb.parent.parent, old_prb.parent.parent.parent]:
            if parent.exists() and not any(parent.iterdir()):
                parent.rmdir()
    print(f'p17 CI: moved {SPLITTER}, {ROUTING_TEST}, and {len(prb_units)} helper units to {FIRST}; removed PR-B')
    print(f'p17 CI: wrote {len(rows)} override ledger rows across {len({row[0] for row in rows})} cuts')


if __name__ == '__main__':
    main()
