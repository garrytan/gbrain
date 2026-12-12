#!/usr/bin/env python3
"""fill.py <created-baseline> <out> classes.tsv [overrides.tsv ...]
Fills class+note for each row of a --write-created baseline.
Later files win. Prints rows with no class (MISSING) and rows whose class is OPEN."""
import sys
src, out, *maps = sys.argv[1:]
m = {}
for f in maps:
    for line in open(f):
        if not line.strip() or line.startswith('#'):
            continue
        p = line.rstrip('\n').split('\t')
        if len(p) < 4:
            print('BADMAP', f, line.rstrip(), file=sys.stderr); continue
        m[(p[0], p[1])] = (p[2], p[3])
lines = open(src).read().split('\n')
res, missing, opened = [], [], []
for line in lines:
    if not line or line.startswith('#'):
        res.append(line); continue
    p = line.split('\t')
    k = (p[0], p[1])
    if k in m:
        p[3], p[4] = m[k]
        if p[3] == 'OPEN' or p[4].strip() in ('', 'TODO', 'GUESS'):
            opened.append(line)
    else:
        missing.append('\t'.join(p[:3]))
    res.append('\t'.join(p))
open(out, 'w').write('\n'.join(res))
for x in missing: print('MISSING\t' + x)
for x in opened: print('OPEN\t' + x)
print(f'rows={sum(1 for l in res if l and not l.startswith("#"))} missing={len(missing)} open={len(opened)}', file=sys.stderr)
