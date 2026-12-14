#!/usr/bin/env python3
"""Per-symbol byte comparison: trunk 31dafce26a (git show) vs the working tree. Facade lines compare after stripping leading spaces."""
import subprocess, difflib
R='/code/garrytan/gbrain'; T='31dafce26a'
def show(p): return subprocess.run(['git','show',f'{T}:{p}'],capture_output=True,text=True,cwd=R).stdout
def wt(p): return open(f'{R}/{p}').read()
def cut(s, sm, em):
    i=s.find(sm)
    if i<0: return None
    j=s.find(em,i+len(sm))
    return s[i:j+len(em)] if j>=0 else None
HR='src/core/persistence/held-reads.ts'; PJ='src/core/engine-sql/persistence-journal.ts'; EM='src/core/engine-members/persistence.ts'
RS='src/core/rust-engine/store-members/sync-hold-store.ts'
spec=[
 ('held-reads Exec',HR,HR,'type Exec =',';\n'),
 ('held-reads readHeldPages',HR,HR,'export function readHeldPages','\n}\n'),
 ('held-reads stampHeldHits',HR,HR,'export async function stampHeldHits','\n}\n'),
 ('held-reads imports',HR,HR,'import ','\ntype Exec'),
 ('PJ HELD_PAGES_SQL+readHeldPageRows',PJ,PJ,'export const HELD_PAGES_SQL','\n}\n'),
 ('PJ HeldHitQuery..readHeldHitRows',PJ,PJ,'/** The query of `readHeldHitRows`','\n}\n'),
 ('engine-members readHeldPageRows',EM,EM,'  readHeldPageRows<','\n'),
 ('engine-members readHeldHitRows',EM,EM,'  readHeldHitRows<','\n'),
 ('RS readHeldPageRows',RS,RS,'export const readHeldPageRows','\n};\n'),
 ('RS readHeldHitRows',RS,RS,'export const readHeldHitRows','\n};\n'),
 ('pglite readHeldPageRows','src/core/pglite-engine.ts','src/core/pglite-engine/facade-members.ts','readHeldPageRows<R','\n'),
 ('pglite readHeldHitRows','src/core/pglite-engine.ts','src/core/pglite-engine/facade-members.ts','readHeldHitRows<R','\n'),
 ('postgres readHeldPageRows','src/core/postgres-engine.ts','src/core/postgres-engine.ts','  readHeldPageRows<R','\n'),
 ('postgres readHeldHitRows','src/core/postgres-engine.ts','src/core/postgres-engine.ts','  readHeldHitRows<R','\n'),
]
for label,tp,hp,sm,em in spec:
    a=cut(show(tp),sm,em); b=cut(wt(hp),sm,em)
    if a is None or b is None: print(f'== {label}: MISSING trunk={a is not None} head={b is not None}'); continue
    if label.startswith(('pglite','postgres')): a=a.lstrip(); b=b.lstrip()
    if a==b: print(f'== {label}: IDENTICAL ({len(a.encode())} bytes)'); continue
    print(f'== {label}: DIFFERS'); print(''.join(difflib.unified_diff(a.splitlines(True),b.splitlines(True),f'trunk:{tp}',f'head:{hp}',n=0)))
