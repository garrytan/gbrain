#!/usr/bin/env python3
"""Option A mutants. Each mutant edits one file, runs its kill set, restores the file, checks the tree is back."""
import subprocess, sys, os, hashlib
WT = '/code/wt-c1-journal'
OUT = '/var/tmp/h8/evidence/b/mut'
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
    return (path, lambda s: subprocess.run(['git', 'show', f'HEAD:{path}'], cwd=WT, capture_output=True, text=True, check=True).stdout)

BYTE = 'the links outcome and the effect rows are byte-identical'
EL = 'src/core/persistence/effect-links.ts'
EF = 'src/core/persistence/effects.ts'
MUTANTS = [
    ('B1-links-skipped-targets-dropped', sub(EL, "skipped_targets: skipped.slice(0, SKIPPED_TARGET_LIMIT),", "skipped_targets: skipped.slice(0, 0),"), [SV], []),
    ('B2-links-added-off-by-one', sub(EL, "return { links: 'committed', added, removed,", "return { links: 'committed', added: added + 1, removed,"), [SV], []),
    ('B3-links-superseded-key-renamed-107', sub(EL, "  const skip = (tx: Pick<BrainEngine, 'completeEffectRow'>, reason: string) => completeEffect(tx, effect, { links: 'skipped', reason });\n  const row = await engine.readWriteRequestById", "  const skip = (tx: Pick<BrainEngine, 'completeEffectRow'>, reason: string) => completeEffect(tx, effect, { links: 'skipped', why: reason });\n  const row = await engine.readWriteRequestById"), [SV], []),
    ('B4-embedding-superseded-reason-603', sub(EF, "snapshot.page.id !== effect.data.page_id)) {\n    await completeEffect(engine, effect, { embedding: 'superseded', reason: 'revision_changed' }); return;", "snapshot.page.id !== effect.data.page_id)) {\n    await completeEffect(engine, effect, { embedding: 'superseded', reason: 'page_moved' }); return;"), [SV], []),
    ('B5-links-committed-as-skipped', sub(EL, "return { links: 'committed', added, removed,", "return { links: 'skipped', added, removed,"), [SV], []),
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
        r = subprocess.run([ARM, *arm_files, '-t', BYTE], cwd=WT, capture_output=True, text=True)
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
