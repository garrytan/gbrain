#!/usr/bin/env python3
"""Place only p17 documentation and guard metadata snapshots.

Run from the repository root after the current parts manifest is present:

  python3 docs/handoff/parts-cutter/generator/p17_docs.py

The generator makes no product-source or test edits. It keeps an earlier,
existing master document until its named counterpart is available. Where a
current cut needs a document that master does not yet contain, it writes a
bounded snapshot from the merged document with only future repository paths
masked; each path returns at its existing landing cut. Every overridden path
returns to the exact merged text at its final cut.

It also:
- keeps the page-body-reader baseline aligned with the source in each cut;
- adds only the merged doctor-golden pregate allowlist entry; and
- supplies the exact existing engine-swap write-fence documentation section
  while the registry names it, without advancing the rest of that guide.

It rejects rows or blobs owned by another producer. Re-running it is
idempotent.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[4]
D = ROOT / 'docs/handoff/parts-cutter'
PLAN_PATH = D / 'cut-plan.json'
LEDGER_PATH = D / 'overrides.tsv'
OWN = 'p17_docs.py'
FINAL = '9.4'

# Exact diagnostics from /var/tmp/p17-late-cut-triage.md. Each document is
# rendered only as far as the target files already present in that cut.
DOC_STARTS = {
    'docs/architecture/key-files/canonical-reconciliation-continued.md': '8.3',
    'docs/architecture/key-files/commands-3.md': '8.3',
    'docs/architecture/key-files/commit-notifier.md': '6.4',
    'docs/architecture/key-files/core-ai.md': '8.3',
    'docs/architecture/key-files/engines-2-continued.md': '8.3',
    'docs/architecture/key-files/engines-2-last.md': '8.3',
    'docs/architecture/key-files/engines-2-more-continued.md': '8.3',
    'docs/architecture/key-files/engines-2-more.md': '8.3',
    'docs/architecture/key-files/engines-2.md': '8.3',
    'docs/architecture/key-files/files-and-sync-1.md': '8.3',
    'docs/architecture/key-files/memory-purge.md': '7.3',
    'docs/architecture/key-files/skills-continued.md': '8.7',
}

DOC_TARGETS = {
    'docs/architecture/key-files/canonical-reconciliation-continued.md': {
        'test/engine-parity/sync-admission-effects.test.ts': '9.3',
        'test/engine-parity/sync-pass-pages.test.ts': '9.3',
        'test/engine-parity/sync-run-reads.test.ts': '9.3',
    },
    'docs/architecture/key-files/commands-3.md': {
        'test/engine-swap-policy-dec3.test.ts': '9.2',
        'test/engine-swap-refusals-s5b.test.ts': '9.2',
        'test/engine-swap-run.serial.test.ts': '9.2',
    },
    'docs/architecture/key-files/commit-notifier.md': {
        'test/engine-parity/first-due.test.ts': '9.4',
        'test/engine-parity/sync-requests.test.ts': '9.4',
    },
    'docs/architecture/key-files/core-ai.md': {
        'test/engine-gateway.test.ts': '9.4',
        'test/engine-gateway.serial.test.ts': '9.3',
    },
    'docs/architecture/key-files/engines-2-continued.md': {
        'test/engine-parity/remote-access-matrix.test.ts': '9.3',
        'test/engine-parity/search-caller-refusals.test.ts': '9.2',
    },
    'docs/architecture/key-files/engines-2-last.md': {
        'test/enforced-member-folder-view.test.ts': '9.3',
        'test/engine-parity/enforced-member-reads.test.ts': '9.3',
        'test/engine-parity/page-mutation-reads.test.ts': '9.3',
        'test/engine-parity/repair-facts-previews-2.test.ts': '9.4',
        'test/engine-parity/repair-history-kinds.test.ts': '9.4',
        'test/engine-parity/repair-runner.test.ts': '9.4',
        'test/engine-parity/repair-takes-timeline.test.ts': '9.4',
    },
    'docs/architecture/key-files/engines-2-more-continued.md': {
        'test/engine-parity/bench-save-repro.test.ts': '9.4',
        'test/engine-parity/bound-write.test.ts': '9.4',
        'test/engine-parity/extract-takes-reads.test.ts': '9.2',
        'test/engine-parity/facts-purge-sites.test.ts': '9.2',
        'test/engine-parity/managed-write-scope.test.ts': '9.4',
        'test/engine-parity/remote-links.test.ts': '9.4',
    },
    'docs/architecture/key-files/engines-2-more.md': {
        'test/engine-parity/access-tokens.test.ts': '9.3',
        'test/engine-parity/facts-repair.test.ts': '9.2',
        'test/engine-parity/oauth-clients.test.ts': '9.4',
        'test/engine-parity/repair-history-kinds.test.ts': '9.4',
        'test/engine-swap-store-fence-owner.test.ts': '9.2',
        'test/rust-owner-failover.test.ts': '9.3',
    },
    'docs/architecture/key-files/engines-2.md': {
        'test/engine-parity/search-caller-refusals.test.ts': '9.2',
    },
    'docs/architecture/key-files/files-and-sync-1.md': {
        'test/engine-parity/source-resolver-reads.test.ts': '9.4',
    },
    'docs/architecture/key-files/memory-purge.md': {
        'test/belief-ledger-restore.test.ts': '9.4',
        'test/engine-parity/facts-purge-sites.test.ts': '9.2',
    },
    'docs/architecture/key-files/files-and-sync-1.md': {
        'test/engine-parity/source-resolver-reads.test.ts': '9.4',
    },

    'docs/architecture/key-files/skills-continued.md': {
        'test/openclaw-skill-plugin-session-classes.serial.test.ts': '9.3',
        'test/openclaw-skill-plugin-session-state.serial.test.ts': '9.3',
        'test/openclaw-skill-plugin.serial.test.ts': '9.3',
    },
}


def git(*args: str, text: str | None = None) -> str:
    return subprocess.run(['git', '-C', str(ROOT), *args], input=text, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          check=True).stdout


def exists(rev: str, path: str) -> bool:
    return subprocess.run(['git', '-C', str(ROOT), 'cat-file', '-e', f'{rev}:{path}'],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def blob(text: str) -> str:
    return hashlib.sha1(f'blob {len(text.encode())}\0'.encode() + text.encode()).hexdigest()


def output(cut: str, path: str, text: str) -> str:
    dst = D / 'overrides' / cut / f'{path}.blob'
    want = blob(text)
    # Generated snapshots may change only when this generator owns their
    # matching ledger row; other producers' blobs are immutable.
    if dst.exists() and blob(dst.read_text()) != want:
        row = find_row(LEDGER_PATH.read_text().splitlines(), cut, path)
        if not owner(row):
            raise RuntimeError(f'{dst}: differs from another producer output')
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(text)
    actual = git('hash-object', '-w', '--no-filters', str(dst)).strip()
    if actual != want:
        raise RuntimeError(f'{dst}: hash mismatch {actual} != {want}')
    return actual


def owner(row: str | None) -> bool:
    return row is not None and row.split('\t')[3].startswith(OWN + ' ')


def find_row(rows: list[str], cut: str, path: str) -> str | None:
    found = [r for r in rows[1:] if r.startswith(f'{cut}\t{path}\t')]
    if len(found) > 1:
        raise RuntimeError(f'{cut} {path}: duplicate ledger rows')
    return found[0] if found else None


def upsert(plan: dict, rows: list[str], cut: str, path: str, value: str | None,
           source: str, why: str) -> list[str]:
    current = plan.setdefault('overrides', {}).setdefault(cut, {}).get(path)
    row = find_row(rows, cut, path)
    line = f"{cut}\t{path}\t{value or 'null'}\t{source}\t{why}"
    if current == value and row == line:
        return rows
    # A null end-marker is a deliberate prior override boundary, not an
    # unrelated producer's text. Replace it only when this generator writes a
    # new snapshot beginning at that same cut.
    if current is None and row is not None and row.split('\t')[2] == 'null' and value is not None:
        plan['overrides'][cut][path] = value
        return [r for r in rows if r != row] + [line]
    if (current is None) != (row is None):
        raise RuntimeError(f'{cut} {path}: plan and ledger disagree')
    if row is not None and not owner(row):
        raise RuntimeError(f'{cut} {path}: owned by another generator')
    plan['overrides'][cut][path] = value
    return [r for r in rows if r != row] + [line]


def cut_index(plan: dict, cut: str) -> int:
    return plan['prs'].index(cut)


def snapshot_doc(merged: str, path: str, targets: dict[str, str], cut: str, plan: dict) -> str:
    text = git('show', f'{merged}:{path}')
    here = cut_index(plan, cut)
    for target, landing in targets.items():
        if here < cut_index(plan, landing):
            # Keep the sentence grammatically meaningful while avoiding a path
            # that does not exist in this cut. The original existing reference
            # returns verbatim as soon as the counterpart lands.
            text = text.replace(target, 'the matching test')
    return text


def page_body_snapshot(master: str, merged: str, phase: str) -> str:
    text = git('show', f'{merged}:scripts/page-body-readers-baseline.tsv')
    master_rows = git('show', f'{master}:scripts/page-body-readers-baseline.tsv').splitlines()
    needed = {
        'src/cli/enforced-member.ts\tstoredPage\tsql\tINLINE\trefuses a segmented page with assertInlineBody before its body is read',
        'src/core/reindex-consent.ts\testimateReindexSpend\tsql\tMETA\t',
    }
    selected = [row for row in master_rows if row in needed]
    if set(selected) != needed:
        raise RuntimeError('reviewed master page-body rows changed')
    rows = text.splitlines()
    if phase == '5.4':
        rows = [r for r in rows if 'src/core/engine-swap/failback-copy.ts\twritePage\t' not in r] + selected
    elif phase == '9.1':
        rows += selected
    elif phase == '9.3':
        rows = [r for r in rows if not r.startswith('src/core/reindex-consent.ts\testimateReindexSpend\t')] + [selected[1]]
    else:
        raise ValueError(phase)
    # The guard accepts rows in source order; preserve that invariant instead
    # of introducing a new action, reason, or permissive exemption.
    if len(rows) != len(set(rows)):
        raise RuntimeError(f'{phase}: duplicate page-body baseline row')
    return '\n'.join(rows) + '\n'


def pregate_snapshot(master: str, merged: str) -> str:
    base = json.loads(git('show', f'{master}:.gstack/pregate.json'))
    final = json.loads(git('show', f'{merged}:.gstack/pregate.json'))
    wanted = [entry for entry in final['allowlist']
              if entry.get('finding') == 'env.kv' and entry.get('paths') == [
                  'test/fixtures/goldens/doctor/hot-checks-pglite-json.json',
                  'test/fixtures/goldens/doctor/hot-checks-postgres-json.json']]
    if len(wanted) != 1:
        raise RuntimeError('expected one exact doctor-golden pregate entry')
    # Do not import the unrelated tally entry or reorder any current policy.
    base['allowlist'].append(wanted[0])
    return json.dumps(base, indent=2) + '\n'


def write_fence_section(merged: str) -> str:
    path = 'docs/guides/engine-swap.md'
    text = git('show', f'{merged}:{path}')
    start = text.index('<a id="write-fence">')
    # The next named anchor bounds the existing write-fence section. It avoids
    # pulling the later fingerprint and failback sections into an early cut.
    after = text.find('\n<a id="', start + 1)
    if after < 0:
        raise RuntimeError('merged write-fence section has no following named topic')
    return text[start:after]


def replace_write_fence(text: str, section: str) -> str:
    start = text.index('<a id="write-fence">')
    # Existing early snapshots use either a level-two or level-three heading
    # after the anchor. The next anchor starts the next independently named
    # guide topic, so replacement cannot consume unrelated guide content.
    after = text.find('\n<a id="', start + 1)
    if after < 0:
        raise RuntimeError('write-fence snapshot has no following named topic')
    return text[:start] + section + text[after:]


def apply() -> None:
    plan = json.loads(PLAN_PATH.read_text())
    master, merged = plan['master'], plan['merged']
    git('rev-parse', '--verify', master)
    git('rev-parse', '--verify', merged)
    rows = LEDGER_PATH.read_text().splitlines()
    if not rows or rows[0] != 'cut\tpath\tblob\tsource\twhy':
        raise RuntimeError('unexpected override ledger header')

    # Existing master docs remain unchanged until all of their counterpart
    # paths exist. New docs need a bounded G snapshot so their established
    # navigation chain remains present in the cut.
    for path, targets in DOC_TARGETS.items():
        # A master document can still name a file the partial cut deletes.
        # Start from the existing merged doc and mask only names unavailable in
        # the cut, rather than assuming master presence makes every link valid.
        if not exists(merged, path):
            raise RuntimeError(f'{path}: absent from merged')
        plan['files'][path] = FINAL
        cuts = {DOC_STARTS[path], *(landing for landing in targets.values() if landing != FINAL)}
        for cut in sorted(cuts, key=lambda c: cut_index(plan, c)):
            text = snapshot_doc(merged, path, targets, cut, plan)
            value = output(cut, path, text)
            rows = upsert(plan, rows, cut, path, value,
                          f'{OWN} G snapshot', 'p17: hide only future repository paths until their planned counterpart')

    # engines-2-purge is a new 7.3 page. Its final references point at the
    # 9.1 shadow page. Retain all existing G text and replace only that missing
    # link until its target arrives.
    purge = 'docs/architecture/key-files/engines-2-purge.md'
    assert not exists(master, purge) and plan['files'][purge] in ('7.3', '9.1')
    plan['files'][purge] = '9.1'
    purge_text = git('show', f'{merged}:{purge}').replace(
        '[Engines (2/2, shadow)](engines-2-shadow.md)', 'the later Engines (2/2, shadow) entry')
    value = output('7.3', purge, purge_text)
    rows = upsert(plan, rows, '7.3', purge, value, f'{OWN} G snapshot',
                  'p17: preserve a valid navigation page until engines-2-shadow.md lands at 9.1')

    # The baseline is a whole file in the original plan, so defer final G text
    # and restore only the reviewed source rows at the documented cut boundary.
    baseline = 'scripts/page-body-readers-baseline.tsv'
    assert plan['files'][baseline] in ('5.4', FINAL)
    plan['files'][baseline] = FINAL
    for cut in ('5.4', '9.1', '9.3'):
        value = output(cut, baseline, page_body_snapshot(master, merged, cut))
        rows = upsert(plan, rows, cut, baseline, value, f'{OWN} source snapshot',
                      'p17: page-body baseline follows the source present in this cut')

    # Keep all current pregate configuration, adding only the final golden row
    # when both exact golden fixtures have landed. Other late config remains
    # owned by its own placement work.
    pregate = '.gstack/pregate.json'
    assert plan['files'][pregate] == FINAL
    value = output('5.1i', pregate, pregate_snapshot(master, merged))
    rows = upsert(plan, rows, '5.1i', pregate, value, f'{OWN} master + G row',
                  'p17: add only the exact final doctor-golden env.kv allowlist row')

    # ERROR_CATALOGUE already names this code at 5.1a. p16's early plan-guide
    # override expires at 5.1d; restart from that exact existing snapshot and
    # replace only its named write-fence section with the exact merged text.
    # No 9.1 command or failback documentation is pulled forward.
    swap_guide = 'docs/guides/engine-swap.md'
    assert plan['files'][swap_guide] == '9.1'
    previous = plan['overrides']['5.1a'][swap_guide]
    assert previous and find_row(rows, '5.1a', swap_guide) is not None
    early = git('cat-file', 'blob', previous)
    value = output('5.1d', swap_guide, replace_write_fence(early, write_fence_section(merged)))
    rows = upsert(plan, rows, '5.1d', swap_guide, value, f'{OWN} exact G section',
                  'p17: engine_swap_write_fenced docs anchor without unrelated 9.1 guide content')

    PLAN_PATH.write_text(json.dumps(plan, indent=0, sort_keys=True))
    LEDGER_PATH.write_text('\n'.join(rows) + '\n')
    print('p17 docs metadata: navigation snapshots, page-body baseline, pregate golden row, and write-fence section')


if __name__ == '__main__':
    apply()
