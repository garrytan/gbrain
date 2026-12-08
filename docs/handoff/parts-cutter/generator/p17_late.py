#!/usr/bin/env python3
"""Apply exact existing test texts at the owned late-cut boundary.

Run from the repository root. No product source changes or protected refs.
The input ledger holds candidates, not passing evidence. Every output still
needs isolated validation on its materialized cut. Idempotent.
"""
import csv
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[4]
D = ROOT / 'docs/handoff/parts-cutter'
PLAN = D / 'cut-plan.json'


def git(*args, data=None):
    return subprocess.run(['git', '-C', str(ROOT), *args], input=data,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          check=True).stdout


def apply():
    plan = json.loads(PLAN.read_text())
    merged = plan['merged']
    git('rev-parse', '--verify', merged)
    ledger = D / 'overrides.tsv'
    lines = ledger.read_text().splitlines()
    rows = list(csv.DictReader((D / 'p17/late-test-overrides.tsv').open(), delimiter='\t'))
    seen = set()
    for row in rows:
        cut, path = row['cut'], row['path']
        assert (cut, path) not in seen, (cut, path)
        seen.add((cut, path))
        assert cut == '8.7' and path.startswith('test/') and path.endswith('.test.ts'), row
        assert path in plan['files'] and plan['prs'].index(plan['files'][path]) > plan['prs'].index(cut), row
        assert git('ls-tree', merged, '--', path).strip(), path
        text = git('show', f'{merged}:{path}')
        blob = git('hash-object', '-w', '--stdin', data=text).decode().strip()
        dst = D / 'overrides' / cut / (path + '.blob')
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(text)
        plan.setdefault('overrides', {}).setdefault(cut, {})[path] = blob
        lines = [line for line in lines if not line.startswith(f'{cut}\t{path}\t')]
        lines.append(f"{cut}\t{path}\t{blob}\tG {merged[:10]}\tp17: {row['reason']}")
    moves = []
    for path in ['test/page-row-deleters-guard-6712.test.ts', 'test/trust-write-gate-drift.test.ts']:
        for key, before in list(plan['hubs'][path].items()):
            if 'src/core/engine-swap/failback-copy.ts' in key:
                assert before in ('5.1i', '9.1'), (path, key, before)
                plan['hubs'][path][key] = '9.1'
                moves.append((path, key, before, '9.1'))
    path = 'test/engine-swap-cli.test.ts'
    for key, before in list(plan['hubs'][path].items()):
        premature = key.startswith('call:describe:engine swap --plan / call:test') or ' / var:RUST_LOSSES / ' in key or ' / var:MIXED_LINES / ...RUST_LOSSES' in key
        if premature:
            assert before in ('5.1i', '9.1'), (key, before)
            plan['hubs'][path][key] = '9.1'
            moves.append((path, key, before, '9.1'))
    path = 'test/scripts/rust-cli-parity-workflow.test.ts'
    for key, before in list(plan['hubs'][path].items()):
        assert before in ('5.1i', '9.3'), (key, before)
        plan['hubs'][path][key] = '9.3'
        moves.append((path, key, before, '9.3'))
    path = 'test/trust-write-gate-drift.test.ts'
    key = 'var:EXEMPT / src/core/calibration/undo-wave.ts'
    before = plan['hubs'][path][key]
    assert before in ('5.1i', '9.4'), (path, key, before)
    plan['hubs'][path][key] = '9.4'
    moves.append((path, key, before, '9.4'))
    # These two exact merged-tree fixtures have no master copy. Their tests
    # first land at 7.2, so masterOnly incorrectly makes every later cut red.
    for name in ['fact-cache-watermark', 'trust-generation']:
        path = f'test/fixtures/goldens/sql-text/{name}.json'
        assert git('ls-tree', merged, '--', path).strip(), path
        if path in plan['masterOnly']:
            plan['masterOnly'].remove(path)
        assert plan['files'].get(path) in (None, '7.2'), path
        plan['files'][path] = '7.2'
    # Store stable original ownership, including on subsequent idempotent runs.
    (D / 'p17/late-test-moves.tsv').write_text('path\tkey_json\tfrom\tto\n' + ''.join(
        f'{path}\t{json.dumps(key)}\t5.1i\t{after}\n' for path, key, before, after in moves))
    # Keep writer inventories exact for the source actually present. The
    # failback writer arrives at 9.1; the old undo-wave direct write remains
    # until 9.4. Preserve that existing master row rather than add an exemption.
    master = plan['master']
    docpath = 'docs/architecture/system-of-record.md'
    git('ls-tree', master, '--', docpath)
    old_doc = git('show', f'{master}:{docpath}').decode()
    undo_rows = [line for line in old_doc.splitlines(True) if line.startswith('- `src/core/calibration/undo-wave.ts`')]
    assert len(undo_rows) == 1, undo_rows
    base_doc = git('show', f'{merged}:{docpath}').decode()
    # Overrides stop at a whole-file landing. Defer that landing and preserve
    # the original early text with an exact blob so earlier cuts do not change.
    for path, landing in [(docpath, '9.4'), ('docs/architecture/canonical-writers.tsv', '9.1')]:
        prior = plan['files'][path]
        assert prior in ('5.4', landing), (path, prior)
        plan['files'][path] = landing
        raw = git('show', f'{merged}:{path}')
        blob = git('hash-object', '-w', '--stdin', data=raw).decode().strip()
        dst = D / 'overrides/5.4' / (path + '.blob')
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(raw)
        plan.setdefault('overrides', {}).setdefault('5.4', {})[path] = blob
        lines = [line for line in lines if not line.startswith(f'5.4\t{path}\t')]
        lines.append(f'5.4\t{path}\t{blob}\tG {merged[:10]}\tp17: preserve existing earlier-cut text before bounded inventory repairs')
    for cut in ['8.7', '9.1']:
        text = base_doc
        if cut == '8.7':
            text = ''.join(line for line in text.splitlines(True) if 'src/core/engine-swap/failback-copy.ts' not in line)
        marker = '<!-- write-attribution-unattributed:start -->\n'
        assert marker in text
        text = text.replace(marker, marker + undo_rows[0])
        blob = git('hash-object', '-w', '--stdin', data=text.encode()).decode().strip()
        dst = D / 'overrides' / cut / (docpath + '.blob')
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(text)
        plan.setdefault('overrides', {}).setdefault(cut, {})[docpath] = blob
        lines = [line for line in lines if not line.startswith(f'{cut}\t{docpath}\t')]
        lines.append(f'{cut}\t{docpath}\t{blob}\tp17 inventory snapshot\tp17: writer rows follow existing source placement')
    path = 'docs/architecture/canonical-writers.tsv'
    text = git('show', f'{merged}:{path}').decode()
    text = ''.join(line for line in text.splitlines(True) if not line.startswith('src/core/engine-swap/failback-copy.ts\t'))
    blob = git('hash-object', '-w', '--stdin', data=text.encode()).decode().strip()
    dst = D / 'overrides/8.7' / (path + '.blob')
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(text)
    plan.setdefault('overrides', {}).setdefault('8.7', {})[path] = blob
    lines = [line for line in lines if not line.startswith(f'8.7\t{path}\t') and not line.startswith(f'9.1\t{path}\t')]
    plan.setdefault('overrides', {}).setdefault('9.1', {})[path] = None
    lines += [f'8.7\t{path}\t{blob}\tp17 inventory snapshot\tp17: omit writer absent until 9.1', f'9.1\t{path}\tnull\t-\tp17: existing writer and original inventory now land together']
    # The serial test rename removes one unit-memory entry. Place only the
    # existing sharding metadata, not a new policy or a changed memory budget.
    path = 'scripts/sharding.ts'
    old = git('show', f'{master}:{path}').decode()
    new = git('show', f'{merged}:{path}').decode()
    old_code = [line for line in old.splitlines() if not line.lstrip().startswith('*')]
    new_code = [line for line in new.splitlines() if not line.lstrip().startswith('*')]
    assert [line for line in old_code if line.strip() != '"test/belief-ledger-restore.test.ts",'] == new_code
    for cut, path, text, why in [
        ('5.1i', path, new, 'remove the unit-memory row for the existing serial-test rename'),
    ]:
        blob = git('hash-object', '-w', '--stdin', data=text.encode()).decode().strip()
        dst = D / 'overrides' / cut / (path + '.blob')
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(text)
        plan.setdefault('overrides', {}).setdefault(cut, {})[path] = blob
        lines = [line for line in lines if not line.startswith(f'{cut}\t{path}\t')]
        lines.append(f'{cut}\t{path}\t{blob}\tG {merged[:10]}\tp17: {why}')
    # The error vocabulary arrives at 6.7. Carry its exact existing guide row
    # without bringing unrelated 9.2 guide material forward.
    path = 'docs/guides/write-refusals.md'
    text = git('show', f'{master}:{path}').decode()
    final = git('show', f'{merged}:{path}').decode()
    row = [line for line in final.splitlines(True) if line.startswith('| <a id="engine_capability_missing"')]
    assert len(row) == 1 and 'id="engine_capability_missing"' not in text
    table_end = text.index('\n\n', text.index('| Reason |'))
    text = text[:table_end] + '\n' + row[0].rstrip('\n') + text[table_end:]
    blob = git('hash-object', '-w', '--stdin', data=text.encode()).decode().strip()
    dst = D / 'overrides/6.7' / (path + '.blob')
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(text)
    plan.setdefault('overrides', {}).setdefault('6.7', {})[path] = blob
    lines = [line for line in lines if not line.startswith(f'6.7\t{path}\t')]
    lines.append(f'6.7\t{path}\t{blob}\tG existing row\tp17: guide row accompanies engine capability refusal vocabulary')
    # The sampler's mapped journal inventory already lands at 5.1a. Preserve
    # the older scenario body until 9.2, but pair its exact key assertion with
    # that inventory. The full G helper imports the later write-bar feature.
    path = 'test/helpers/shadow-write-compare-scenarios.ts'
    old = git('show', f'{master}:{path}').decode()
    final = git('show', f'{merged}:{path}').decode()
    needle = 'expect([...JOURNAL_MEMBER_STATEMENTS.keys()].sort()).toEqual'
    before = [line for line in old.splitlines(True) if needle in line]
    after = [line for line in final.splitlines(True) if needle in line]
    assert len(before) == len(after) == 1
    text = old.replace(before[0], after[0])
    blob = git('hash-object', '-w', '--stdin', data=text.encode()).decode().strip()
    dst = D / 'overrides/8.7' / (path + '.blob')
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(text)
    plan.setdefault('overrides', {}).setdefault('8.7', {})[path] = blob
    lines = [line for line in lines if not line.startswith(f'8.7\t{path}\t')]
    lines.append(f'8.7\t{path}\t{blob}\tG exact assertion line\tp17: pair the existing journal key assertion with the already-present sampler inventory; retain older scenarios until 9.2')
    PLAN.write_text(json.dumps(plan, indent=0, sort_keys=True))
    ledger.write_text('\n'.join(lines) + '\n')
    print(f'p17 late-test overrides: {len(rows)} exact existing blobs')


if __name__ == '__main__':
    apply()
