#!/usr/bin/env python3
"""mkmerged.py <groupdir> <proof round dir> <out.md>: the merged-PR section (cap15k ruling) for the manifest.
Reads groups.tsv, uncalled counts (uncalgroup.py), sim3-*.tsv, <round>/summary.txt and <round>/<id>.tree."""
import sys, subprocess, re, collections, datetime as dt
GD, RD, OUT = sys.argv[1:4]
REPO = '/var/tmp/trunk2/r5/laneA'
MASTER = 'e5bdba554e633c1412118a60ae6ca473e8baa35b'
G = [l.split('\t') for l in open(f'{GD}/groups.tsv').read().splitlines()]
RDS = RD.split(':')  # first round dir that holds a cut wins
summ = {}; src = {}
for rd in reversed(RDS):
    for l in open(f'{rd}/summary.txt').read().splitlines():
        f = l.split(); summ[f[0]] = dict(x.split('=', 1) for x in f[1:] if '=' in x); src[f[0]] = rd
gpar = {}
for rd in reversed(RDS):
    try:
        for l in open(f'{rd}/group-parity.txt').read().splitlines():
            f = l.split(); gpar[f[0]] = dict(x.split('=', 1) for x in f[1:] if '=' in x)
    except FileNotFoundError: pass
def tree(i):
    try: return open(f'{src[i]}/{i}.tree').read().split()[-1]
    except Exception: return None
def gdiff(i):
    out = {}; cur = None
    try: txt = open(f'{src[i]}/{i}.golden.diff').read()
    except Exception: return out
    for l in txt.split('\n'):
        if l.startswith('diff --git'): cur = l.split(' b/')[-1].replace('test/fixtures/goldens/', ''); out[cur] = []
        elif cur and not l.startswith('index '): out[cur].append(l)
    return {k: '\n'.join(v) for k, v in out.items()}
def git(*a): return subprocess.run(['git', '-C', REPO, *a], capture_output=True, text=True).stdout
prev = git('rev-parse', MASTER + '^{tree}').strip()
size = {}
for r in G:
    t = tree(r[1])
    if not t or not prev: size[r[0]] = None; prev = t; continue
    b = int(subprocess.run(f"git -C {REPO} diff --binary {prev} {t} | wc -c", shell=True, capture_output=True, text=True).stdout)
    ns = git('diff', '--numstat', prev, t).splitlines()
    size[r[0]] = (b, len(ns)); prev = t
unc = collections.defaultdict(lambda: [0, 0])
for x, a, b in (l.split('\t') for l in open(f'{GD}/uncalled-rows.tsv').read().splitlines()):
    unc[a][0] += 1; unc[b][1] += 1
sims = {}
for lab in ['flat-best', 'flat-mid', 'flat-worst', 'flat-worstp1', 'size-best', 'size-mid', 'size-worst', 'size-worstp1']:
    sims[lab] = {p: (d, h) for p, d, h in (l.split('\t') for l in open(f'{GD}/sim3-{lab}.tsv').read().splitlines())}
fmt = lambda v: dt.date.fromisoformat(v[0]).strftime('%a %b %d') + f' {int(v[1])}:00 PST'
o = ['| merged PR | member cuts (tree = `cut <end>`) | depends on | A1 source | test lines | diff | sliced review | UNCALLED +/-/total | end cut: tsc / cargo check / init --pglite / init --rust / parity | goldens regenerated | lands (size-scaled) best / middle / worst / worst+1 |',
     '|---|---|---|---:|---:|---:|---|---|---|---|---|']
run = 0; prevg = {}
for r in G:
    n, end, cuts, a1, t, lvl, deps = r
    s = summ.get(end, {})
    sz = size.get(n)
    dz = f'{sz[0] / 1048576:.1f} MB, {sz[1]} files' if sz else 'not measured'
    sl = ('yes' if sz[0] > 2 * 1048576 else 'no') if sz else '?'
    ad, rm = unc[n]; run += ad - rm
    initr = s.get('init-rust', '?')
    endres = f"{s.get('tsc', '?')} / {s.get('check', '?')} / {s.get('init-pglite', '?')} / {initr} / {s.get('parity', '?')}" if s else 'not run'
    gd = gdiff(end); delta = sorted(k for k in gd if gd[k] != prevg.get(k)) + sorted(f'{k} (back to master)' for k in prevg if k not in gd)
    if end in src and n not in ('PR-A', 'PR-B', 'PR-8', 'C1-proof'): prevg = gd
    regen = ', '.join(delta) if delta else 'none'
    gp = gpar.get(n, {}).get('parity')
    if gp: endres += f' (all member cuts: {gp})'
    dates = ' / '.join(fmt(sims[k][n]) if n in sims[k] else '?' for k in ['size-best', 'size-mid', 'size-worst', 'size-worstp1'])
    o.append(f"| {n} | {cuts} | {deps} | {a1} | {t} | {dz} | {sl} | +{ad} / -{rm} / {run} | {endres} | {regen} | {dates} |")
open(OUT, 'w').write('\n'.join(o) + '\n')
print('\n'.join(o))
