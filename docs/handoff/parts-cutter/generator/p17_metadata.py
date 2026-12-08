#!/usr/bin/env python3
"""Apply independently regenerated per-cut metadata overrides.

Usage:
  python3 docs/handoff/parts-cutter/generator/p17_metadata.py \
    --cut 8.7 --tree /var/tmp/p17-cut-8.7

The caller materializes a cut with the current plan, runs this tool against
that tree, then re-materializes before validating the resulting override. No
snapshot of cut-plan.json is embedded here: unrelated plan rows survive.

For each requested cut this writes exact blobs for metadata that is otherwise
masterOnly:
- coverage.tsv from that cut's coverage generator;
- postgres-unit-arms.txt from that cut's armedFiles()/postgresLanes() scanner;
- rust-tally.tsv only if its historical measurement is complete and valid;
- the filled engine-surface coverage test (optional --smokes);
- package.json registration only when the sole master/merged executable diff
  is check:rust-raw-reads (optional --package-registration).

Historical tally measurements are candidates, never acceptance evidence. A
malformed, duplicate, divergent, zero-completion, or incomplete measurement
is rejected and produces no pin override. Stop reasons come only from the
merged checked-in pin and are retained only for nonzero stopped counts.

Idempotent. Existing unrelated overrides and all plan placement rows remain.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

D = Path(__file__).resolve().parent.parent
REPO = D.parents[2]
PLAN_PATH = D / 'cut-plan.json'
TSV_PATH = D / 'overrides.tsv'
ARMS = Path(__file__).with_name('p17_metadata_arms.ts')
MEASUREMENTS = D / 'proof' / 'rust-tally'
PATHS = {
    'coverage': 'test/engine-parity/coverage.tsv',
    'arms': 'test/postgres-unit-arms.txt',
    'tally': 'test/engine-parity/rust-tally.tsv',
    'smokes': 'test/engine-surface-coverage.test.ts',
    'package': 'package.json',
}


def run(*args: str, cwd: Path = REPO, text: str | None = None) -> str:
    return subprocess.run(args, cwd=cwd, input=text, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True).stdout


def fail(message: str) -> None:
    raise RuntimeError(message)


def cut_index(plan: dict, cut: str) -> int:
    try:
        return plan['prs'].index(cut)
    except ValueError:
        fail(f'unknown cut {cut}')


def ensure_cut_tree(tree: Path, plan: dict, cut: str) -> None:
    if not tree.is_dir():
        fail(f'{tree}: not a materialized tree')
    for rel in ('test/engine-parity/coverage.ts', 'scripts/check-postgres-lane-coverage.ts', 'package.json'):
        if not (tree / rel).is_file():
            fail(f'{tree}: missing {rel}')
    # A prior metadata run may have installed an ordinary tally pin. It is a
    # legitimate rerun input, not evidence that this is the wrong cut.


def blob(text: str) -> str:
    return hashlib.sha1(f'blob {len(text.encode())}\0'.encode() + text.encode()).hexdigest()


def write_blob(cut: str, path: str, text: str, *, replace_p17_owned: bool = False) -> str:
    out = D / 'overrides' / cut / f'{path}.blob'
    expected = blob(text)
    if out.exists():
        actual = run('git', 'hash-object', '--no-filters', str(out)).strip()
        if actual == expected:
            return actual
        if not replace_p17_owned:
            fail(f'{out}: existing blob differs; preserve upstream metadata')
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text)
    actual = run('git', 'hash-object', '-w', '--no-filters', str(out)).strip()
    if actual != expected:
        fail(f'{out}: blob mismatch {actual} != {expected}')
    return actual


def parse_tsv() -> list[str]:
    rows = TSV_PATH.read_text().splitlines()
    if not rows or rows[0] != 'cut\tpath\tblob\tsource\twhy':
        fail(f'{TSV_PATH}: unexpected header')
    return rows


def row_for(rows: list[str], cut: str, path: str) -> str | None:
    matches = [row for row in rows[1:] if row.startswith(f'{cut}\t{path}\t')]
    if len(matches) > 1:
        fail(f'{cut} {path}: duplicate ledger rows')
    return matches[0] if matches else None


def is_p17_owned(row: str | None) -> bool:
    fields = row.split('\t') if row else []
    return len(fields) == 5 and fields[3].startswith('p17_metadata.py ')


def upsert(plan: dict, rows: list[str], cut: str, path: str, value: str, source: str, why: str) -> list[str]:
    overrides = plan.setdefault('overrides', {}).setdefault(cut, {})
    existing_plan = overrides.get(path)
    existing_row = row_for(rows, cut, path)
    exact_row = f'{cut}\t{path}\t{value}\t{source}\t{why}'
    # Exact prior output is a no-op. A differing p17 row may be regenerated
    # after correcting this generator; every other producer remains immutable.
    if (existing_plan is None) != (existing_row is None):
        fail(f'{cut} {path}: plan and ledger disagree; preserve upstream metadata')
    if existing_plan == value and existing_row == exact_row:
        print(f'unchanged {cut} {path} -> {value}')
        return rows
    if existing_plan is not None and not is_p17_owned(existing_row):
        fail(f'{cut} {path}: existing row is upstream-owned; preserve it')
    if existing_plan is not None:
        overrides[path] = value
        print(f'updated p17-owned {cut} {path} -> {value}')
        return [row for row in rows if row != existing_row] + [exact_row]
    overrides[path] = value
    print(f'override {cut} {path} -> {value}')
    return rows + [exact_row]


def metadata_cut_allowed(plan: dict, cut: str, path: str) -> None:
    landing = plan.get('files', {}).get(path)
    if landing is not None and cut_index(plan, cut) >= cut_index(plan, landing):
        fail(f'{path}: whole-file landing {landing} already owns {cut}; do not override it')


def coverage(tree: Path) -> str:
    return run('bun', 'test/engine-parity/coverage.ts', cwd=tree)


def postgres_arms(tree: Path) -> str:
    raw = run('bun', str(ARMS), str(tree))
    report = json.loads(raw)
    files = report.get('files')
    if not isinstance(files, list) or files != sorted(set(files)) or not all(isinstance(x, str) for x in files):
        fail(f'{tree}: invalid armedFiles() result')
    if not files:
        fail(f'{tree}: armedFiles() found no PostgreSQL arms')
    return ('# GENERATED by p17_metadata_arms.ts from this cut\n'
            '# One repo-relative path per line, sorted.\n' + '\n'.join(files) + '\n')


def reasons_at_merged(merged: str) -> dict[str, str]:
    text = run('git', 'show', f'{merged}:{PATHS["tally"]}')
    out: dict[str, str] = {}
    for number, line in enumerate(text.splitlines()[1:], 2):
        fields = line.split('\t')
        if len(fields) not in (3, 4) or not fields[0]:
            fail(f'{PATHS["tally"]} merged row {number}: malformed')
        if len(fields) == 4 and fields[3]: out[fields[0]] = fields[3]
    return out


def expected_parity_files(tree: Path) -> set[str] | None:
    directory = tree / 'test' / 'engine-parity'
    if not directory.is_dir():
        return None
    # The tally contract excludes coverage.test.ts; rust-tally.ts regenerates
    # precisely the remaining test files. A missing directory means the cut is
    # too early to establish an expected set, so historical candidates remain
    # rejected rather than guessed.
    files = {
        f'test/engine-parity/{path.name}'
        for path in directory.iterdir()
        if path.name.endswith('.test.ts') and path.name != 'coverage.test.ts'
    }
    return files or None


def tally_candidate(plan: dict, cut: str, tree: Path) -> tuple[str | None, str]:
    current = tree / PATHS['tally']
    if current.exists():
        return None, f'{PATHS["tally"]} already exists in {cut}; preserve the materialized pin on rerun'
    expected = expected_parity_files(tree)
    if expected is None:
        return None, f'{tree}: no fresh expected ordinary parity-file manifest'
    path = MEASUREMENTS / f'meas-{cut}.tsv'
    if not path.exists():
        return None, f'no historical measurement {path.name}'
    rows = path.read_text().splitlines()
    if not rows or rows[0] != 'cut\tfile\tequal\tstopped\tdiverged':
        return None, f'{path.name}: malformed header'
    accepted: list[tuple[str, int, int]] = []
    seen: set[str] = set()
    reasons = reasons_at_merged(plan['merged'])
    for number, line in enumerate(rows[1:], 2):
        fields = line.split('\t')
        if len(fields) != 5:
            return None, f'{path.name}:{number}: malformed row'
        row_cut, file, equal_s, stopped_s, diverged_s = fields
        if row_cut != cut or not file or file in seen:
            return None, f'{path.name}:{number}: wrong-cut, blank, or duplicate row'
        seen.add(file)
        try:
            equal, stopped, diverged = map(int, (equal_s, stopped_s, diverged_s))
        except ValueError:
            return None, f'{path.name}:{number}: non-integer count'
        if min(equal, stopped, diverged) < 0:
            return None, f'{path.name}:{number}: negative count'
        if diverged:
            return None, f'{path.name}:{number}: divergent={diverged}'
        if equal + stopped == 0:
            return None, f'{path.name}:{number}: zero completion'
        accepted.append((file, equal, stopped))
    measured = {file for file, _equal, _stopped in accepted}
    if measured != expected:
        missing = sorted(expected - measured)
        stale = sorted(measured - expected)
        return None, f'{path.name}: incomplete expected parity set (missing {len(missing)}, stale {len(stale)})'
    if not accepted:
        return None, f'{path.name}: no rows'
    body = ['file\tequal\tstopped\tstop_reason']
    for file, equal, stopped in sorted(accepted):
        reason = reasons.get(file) if stopped else None
        body.append(f'{file}\t{equal}\t{stopped}' + (f'\t{reason}' if reason else ''))
    return '\n'.join(body) + '\n', f'field-named rows from {path.name}; candidate only, validation required without record mode'


def filled_smokes(tree: Path, smokes: Path) -> str:
    if not smokes.is_dir():
        fail(f'{smokes}: not a smoke library directory')
    coverage_path = tree / PATHS['smokes']
    before = coverage_path.read_text()
    # Run on a copy to keep the materialized receipt tree unchanged.
    scratch = tree.parent / f'{tree.name}-p17-smokes'
    if scratch.exists():
        subprocess.run(['rm', '-rf', str(scratch)], check=True)
    subprocess.run(['cp', '-a', str(tree), str(scratch)], check=True)
    try:
        run('bun', str(D / 'uncalled.ts'), str(scratch), '--smokes', str(smokes), cwd=REPO)
        text = (scratch / PATHS['smokes']).read_text()
    finally:
        subprocess.run(['rm', '-rf', str(scratch)], check=True)
    if text == before:
        fail(f'{tree}: uncalled fill made no change; refuse a redundant smoke override')
    return text


def package_registration(plan: dict) -> str:
    master_text = run('git', 'show', f'{plan["master"]}:package.json')
    merged_text = run('git', 'show', f'{plan["merged"]}:package.json')
    master = json.loads(master_text)
    merged = json.loads(merged_text)
    ms, gs = master.get('scripts'), merged.get('scripts')
    key, command = 'check:rust-raw-reads', 'bun scripts/check-rust-raw-reads.ts'
    if not isinstance(ms, dict) or not isinstance(gs, dict) or gs.get(key) != command or key in ms:
        fail('package registration is not the expected merged-only check:rust-raw-reads entry')
    # The full object may differ in release metadata; this override starts from
    # master and adds the one authorized script, so every other key remains
    # byte-for-byte master-derived rather than inherited from merged.
    if {name for name in set(ms) | set(gs) if ms.get(name) != gs.get(name)} != {key}:
        fail('package registration has unauthorized script differences')
    exact = json.loads(master_text)
    exact_scripts = exact.get('scripts')
    if not isinstance(exact_scripts, dict):
        fail('master package.json has no scripts object')
    exact_scripts[key] = command
    if {name for name in set(exact) | set(master) if exact.get(name) != master.get(name)} != {'scripts'}:
        fail('package registration changed a non-script package key')
    if {name for name in set(exact_scripts) | set(ms) if exact_scripts.get(name) != ms.get(name)} != {key}:
        fail('package registration changed more than the authorized script')
    # Preserve master formatting and ordering: insert directly after the
    # matching neighboring script used by the merged registration.
    match = re.search(r'^(?P<indent>\s*)"check:engine-kind-branches": [^\n]+\n', master_text, re.MULTILINE)
    if not match:
        fail('master package.json lacks the expected registration anchor')
    line = f'{match.group("indent")}"{key}": "{command}",\n'
    text = master_text[:match.end()] + line + master_text[match.end():]
    rendered = json.loads(text)
    if rendered != exact:
        fail('master-derived package registration did not serialize exactly')
    return text


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cut', action='append', required=True, help='cut id to generate (repeatable)')
    parser.add_argument('--tree', action='append', required=True, help='matching materialized cut tree (repeatable)')
    parser.add_argument('--only', action='append', choices=tuple(PATHS), help='generate only this metadata kind (repeatable)')
    parser.add_argument('--smokes', action='store_true', help='also fill the engine-surface coverage override')
    parser.add_argument('--smokes-dir', type=Path, default=D / 'uncalled-smokes')
    parser.add_argument('--package-registration', action='store_true', help='also add the authorized package registration override')
    parser.add_argument('--write', action='store_true', help='persist plan, ledger, and blobs (default is dry-run)')
    args = parser.parse_args()
    if len(args.cut) != len(args.tree):
        parser.error('--cut and --tree must have the same count')
    if len(set(args.cut)) != len(args.cut):
        parser.error('each --cut may appear once')

    selected = set(args.only or PATHS)
    if args.smokes:
        selected.add('smokes')
    if args.package_registration:
        selected.add('package')
    plan = json.loads(PLAN_PATH.read_text())
    rows = parse_tsv()
    changes: list[tuple[str, str, str, str, str]] = []
    for cut, raw_tree in zip(args.cut, args.tree):
        tree = Path(raw_tree).resolve()
        ensure_cut_tree(tree, plan, cut)
        for kind, generate, why in [
            ('coverage', coverage, 'exact output from the cut coverage generator'),
            ('arms', postgres_arms, 'present armedFiles() rows excluding the cut guard ALLOWLIST'),
        ]:
            if kind not in selected:
                continue
            path = PATHS[kind]
            metadata_cut_allowed(plan, cut, path)
            changes.append((cut, path, generate(tree), f'p17_metadata.py {kind} at {cut}', f'p17: {why}'))
        if 'tally' in selected:
            tally, why = tally_candidate(plan, cut, tree)
            if tally is None:
                print(f'rejected tally {cut}: {why}', file=sys.stderr)
            else:
                path = PATHS['tally']
                metadata_cut_allowed(plan, cut, path)
                changes.append((cut, path, tally, f'p17_metadata.py tally at {cut}', f'p17: {why}'))
        if 'smokes' in selected:
            path = PATHS['smokes']
            metadata_cut_allowed(plan, cut, path)
            changes.append((cut, path, filled_smokes(tree, args.smokes_dir), f'p17_metadata.py uncalled at {cut}',
                            'p17: exact uncalled fill from this cut; normal/reverse/typecheck still required'))
        if 'package' in selected:
            if cut != '5.4':
                fail(f'package registration begins at 5.4, not {cut}')
            path = PATHS['package']
            metadata_cut_allowed(plan, cut, path)
            changes.append((cut, path, package_registration(plan), f'p17_metadata.py authorized registration at {cut}',
                            'p17: exact merged package text with only check:rust-raw-reads registration'))

    if args.write:
        # Check every destination before writing the first blob. An exact prior
        # p17 write is a no-op; a p16.4 (or other producer) row must fail as
        # one clean no-op, never leave a partially applied draft.
        for cut, path, text, source, why in changes:
            value = blob(text)
            plan_value = plan.get('overrides', {}).get(cut, {}).get(path)
            existing_row = row_for(rows, cut, path)
            expected_row = f'{cut}\t{path}\t{value}\t{source}\t{why}'
            out = D / 'overrides' / cut / f'{path}.blob'
            blob_value = run('git', 'hash-object', '--no-filters', str(out)).strip() if out.exists() else None
            present = [plan_value is not None, existing_row is not None, blob_value is not None]
            exact = plan_value == value and existing_row == expected_row and blob_value == value
            p17_owned = is_p17_owned(existing_row)
            if any(present) and not exact and not (all(present) and p17_owned):
                fail(f'{cut} {path}: existing metadata is not complete p17-owned output; preserve upstream metadata')
    for cut, path, text, source, why in changes:
        print(f'{cut}\t{path}\t{blob(text)}\t{len(text.encode())} bytes')
        if args.write:
            value = write_blob(cut, path, text, replace_p17_owned=is_p17_owned(row_for(rows, cut, path)))
            rows = upsert(plan, rows, cut, path, value, source, why)
    if args.write:
        PLAN_PATH.write_text(json.dumps(plan, indent=0, sort_keys=True) + '\n')
        TSV_PATH.write_text('\n'.join(rows) + '\n')
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (RuntimeError, subprocess.CalledProcessError) as error:
        print(f'p17_metadata: {error}', file=sys.stderr)
        raise SystemExit(1)
