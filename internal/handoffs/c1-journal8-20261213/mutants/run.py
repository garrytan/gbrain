#!/usr/bin/env python3
"""Option A mutants. Each mutant edits one file, runs its kill set, restores the file, checks the tree is back."""
import subprocess, sys, os, hashlib
WT = '/code/wt-c1-journal'
OUT = '/var/tmp/h8/evidence/b/mutA'
os.makedirs(OUT, exist_ok=True)
ARM = '/var/tmp/gate/arm.sh'
GUARD_ENV = dict(os.environ, TMPDIR='/var/tmp', DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test', GBRAIN_TEST_ALLOW_DATABASE_URL='1')
TU = 'test/engine-parity/c1-true-up.test.ts'
SV = 'test/engine-parity/c1-effect-pass-served.test.ts'

def tree_hash():
    d = subprocess.run(['git', 'diff', 'HEAD'], cwd=WT, capture_output=True).stdout
    u = open(os.path.join(WT, TU), 'rb').read()
    return hashlib.sha256(d + u).hexdigest()

def sub(path, old, new):
    def f(s):
        assert s.count(old) == 1, (path, old[:60], s.count(old))
        return s.replace(old, new)
    return (path, f)

def head_version(path):
    return (path, lambda s: subprocess.run(['git', 'show', f'c089be6342a6f6e84c6f0b9e9e95873006695f50:{path}'], cwd=WT, capture_output=True, text=True, check=True).stdout)

MUTANTS = [
    ('M1-true-up-revert', head_version('src/core/persistence/receipt-true-up.ts'), [TU, SV], []),
    ('M2-write-adapter-unregistered', sub('src/core/rust-engine/member-access.ts', "  'trueUpReservations',\n", ''), [TU, SV], ['test/rust-engine-member-access.test.ts']),
    ('M3-read-adapter-unregistered', sub('src/core/rust-engine/member-access.ts', "  'listTrueUpRequests',\n", ''), [TU, SV], ['test/rust-engine-member-access.test.ts']),
    ('M4-family-unregistered', sub('src/core/rust-engine/members/persistence.ts', "  trueUpReservations: 'persistence_journal',\n", ''), [TU, SV], ['test/rust-engine-member-access.test.ts', 'test/engine-surface-coverage.test.ts']),
    ('M5-map-line-removed', sub('src/shadow/write-map.ts', "  trueUpReservations: { tables: ['persistence_requests', 'persistence_counters', 'config'] },\n", ''), [TU], ['test/rust-engine-shadow.test.ts', 'test/shadow-follow-producer.test.ts']),
    ('M6-map-line-narrowed', sub('src/shadow/write-map.ts', "trueUpReservations: { tables: ['persistence_requests', 'persistence_counters', 'config'] }", "trueUpReservations: { tables: ['persistence_requests', 'persistence_counters'] }"), [TU], []),
    ('M7-list-sql-byte', sub('src/core/engine-sql/persistence-housekeeping.ts', "r.id=ANY($1::uuid[])", "r.id = ANY($1::uuid[])"), [TU], []),
    ('M8-write-sql-byte', sub('src/core/engine-sql/persistence-housekeeping.ts', "LEAST(d.freed,c.terminal_bytes)", "LEAST(d.freed, c.terminal_bytes)"), [TU], []),
    ('M9-rust-no-uuid-check', sub('src/core/rust-engine/store-members/housekeeping.ts', "const wanted = ids.map(uuidText);", "const wanted = [...ids];"), [TU], []),
    ('M10-rust-no-bigint-check', sub('src/core/rust-engine/store-members/housekeeping.ts', "effects: effectBytesText(row.effects) }", "effects: row.effects }"), [TU], []),
    ('M11-true-up-skips-unfinished-check', sub('src/core/persistence/receipt-true-up.ts', "if (row.unfinished) return [];", ""), [TU, SV], []),
    ('M12-store-write-adapter-unregistered', sub('src/core/rust-engine/store-members/housekeeping.ts', "export const trueUpReservations: StoreMember", "const trueUpReservationsGone: StoreMember"), [TU, SV], []),
    ('M13-store-read-adapter-unregistered', sub('src/core/rust-engine/store-members/housekeeping.ts', "export const listTrueUpRequests: StoreMember", "const listTrueUpRequestsGone: StoreMember"), [TU, SV], []),
]

only = set(sys.argv[1:])
base = tree_hash()
results = []
for name, (path, edit), arm_files, guard_files in MUTANTS:
    if only and name not in only:
        continue
    full = os.path.join(WT, path)
    orig = open(full).read()
    try:
        open(full, 'w').write(edit(orig))
        killed_by = []
        if guard_files:
            r = subprocess.run(['bun', 'test', *guard_files], cwd=WT, env=GUARD_ENV, capture_output=True, text=True)
            open(f'{OUT}/{name}.guards.out', 'w').write(r.stdout + r.stderr)
            if r.returncode != 0: killed_by.append('guards')
        r = subprocess.run([ARM, *arm_files], cwd=WT, capture_output=True, text=True)
        log = r.stdout + r.stderr
        open(f'{OUT}/{name}.out', 'w').write(log)
        fails = sorted({l.strip() for l in log.splitlines() if l.startswith('(fail)')})
        if r.returncode != 0: killed_by.append(f'arm ({len(fails)} fail lines)')
    finally:
        open(full, 'w').write(orig)
    assert tree_hash() == base, f'tree not restored after {name}'
    verdict = 'KILLED' if killed_by else 'SURVIVED'
    results.append(f'{name}\t{verdict}\t{"; ".join(killed_by)}\t{" | ".join(fails[:3])[:400]}')
    print(results[-1], flush=True)
open(f'{OUT}/summary.tsv', 'a').write('\n'.join(results) + '\n')
