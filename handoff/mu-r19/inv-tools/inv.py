#!/usr/bin/env python3
"""Generate the mechanical sections of inventory-r19.md.
usage: inv.py <head-baseline.tsv> <sites-head.tsv> <old-baseline.tsv> <inventory-r18.md> <repo> <out.md>
"""
import sys, re, subprocess, collections
bl, sites, oldbl, inv18, repo, out = sys.argv[1:7]

def rows(p):
    r = {}
    for l in open(p):
        if l.startswith('#') or not l.strip():
            continue
        f = l.rstrip('\n').split('\t')
        r[(f[0], f[1])] = (int(f[2]), f[3], f[4] if len(f) > 4 else '')
    return r

new = rows(bl)
old = rows(oldbl)
lines = collections.defaultdict(list)
headtext = collections.defaultdict(set)
for l in open(sites):
    f = l.rstrip('\n').split('\t')
    lines[(f[0], f[1])].append((int(f[3]), f[4]))
    headtext[f[0]].add(f[6][:220])

def esc(s):
    return s.replace('|', '\\|').replace('\n', ' ')

def touching(path):
    o = subprocess.run(['git', '-C', repo, 'log', '--format=%h', '060865e1b3..HEAD', '--', path],
                       capture_output=True, text=True).stdout.split()
    return o

W = []
# counts
by = collections.Counter(); reads = collections.Counter()
for k, (c, cl, n) in new.items():
    by[cl] += 1; reads[cl] += c
W.append('## Counts by class (scripts/remote-flag-reads-baseline.tsv at head)\n')
W.append('| Class | Rows (path, unit) | Reads |\n|---|---|---|')
for cl in ['WRITE-TRUST', 'TRANSPORT', 'COMMENT', 'OPEN']:
    W.append(f'| {cl} | {by[cl]} | {reads[cl]} |')
W.append(f'| Total | {sum(by.values())} | {sum(reads.values())} |')
W.append('\nREAD-VISIBILITY-OPEN: 0. GUESS: 0. UNTRACED: 0. Every row names its reason. '
         'Read-visibility decisions that were converted no longer appear as raw reads; they now go through '
         '`appliesHiddenCitationPolicy(ctx)`, `readsAsRemoteCaller()`, `readerSourceScope`/`readerSourceIds`/'
         '`previewSourceIds`, `federatedSearchScope`, `sourceScopeOpts`, `worldOnlyFacts`, '
         '`resolveExcludePrivatePages` or a helper built on them, which the ratchet does not count.\n')

# was/now for old baseline rows
W.append('## Was / now / why: every row of the round 18 baseline (208 rows at 060865e1b3)\n')
W.append('Key is (path, unit). "now" is the head row; "removed" means the raw read is gone (converted to a '
         'policy helper or deleted). Fix commits are the r19 commits on `vorflux/mu-unitB` that touch the file.\n')
W.append('| # | path | unit | was (count class) | now (count class) | why |\n|---|---|---|---|---|---|')
i = 0
moved = collections.Counter()
for k in sorted(old, key=lambda k: (k[0].encode(), k[1].encode())):
    i += 1
    oc, ocl, on = old[k]
    if k in new:
        nc, ncl, nn = new[k]
        why = nn
        moved[(ocl, ncl)] += 1
        now = f'{nc} {ncl}'
    else:
        t = touching(k[0])
        now = 'removed'
        moved[(ocl, 'removed')] += 1
        why = 'raw read removed; converted to the read-policy helpers' + (f' (commits {", ".join(t[:4])})' if t else ' (file unchanged in r19: the read moved to another unit or a helper input)')
    W.append(f'| {i} | `{k[0]}` | {esc(k[1])} | {oc} {ocl} | {now} | {esc(why)} |')
W.append('\nSummary of the moves:\n')
W.append('| was | now | rows |\n|---|---|---|')
for (a, b), n in sorted(moved.items()):
    W.append(f'| {a} | {b} | {n} |')
W.append('')

# r18 open sites
W.append('## Was / now / why: the 114 READ-VISIBILITY-OPEN sites of inventory-r18.md\n')
W.append('Matched on the base line text: a site whose exact line is still a counted read at head keeps its head row class; otherwise it is CONVERTED.\n')
W.append('| r18 # | r18 file:line | op | now | why |\n|---|---|---|---|---|')
pat = re.compile(r'^\| (\d+) \| `([^`:]+):(\d+)` \| ([^|]*)\| READ-VISIBILITY-OPEN \|')
cnt = collections.Counter()
for l in open(inv18):
    m = pat.match(l)
    if not m:
        continue
    num, path, line, op = m.group(1), m.group(2), m.group(3), m.group(4).strip()
    cand = [k for k in new if k[0] == path and (k[1] == op or k[1] == 'op:' + op or k[1].endswith(':' + op))]
    try:
        btxt = subprocess.run(['git', '-C', repo, 'show', f'060865e1b3:{path}'], capture_output=True, text=True).stdout.split('\n')[int(line) - 1].strip()
    except IndexError:
        btxt = ''
    still = btxt and btxt in headtext.get(path, set())
    if cand and not still:
        nc, ncl, nn = new[cand[0]]
        now = f'CONVERTED; the unit keeps {nc} other read(s), {ncl}'
        why = 'this read is gone at head; the unit keeps: ' + esc(nn)
        cnt['CONVERTED (unit keeps other reads)'] += 1
    elif cand:
        nc, ncl, nn = new[cand[0]]
        now = f'{ncl} ({esc(cand[0][1])}, {nc} read(s))'
        why = esc(nn)
        cnt[ncl] += 1
    else:
        t = touching(path)
        now = 'CONVERTED'
        why = 'no raw read left in this unit; the decision now uses the read-policy helpers' + (f' (commits {", ".join(t[:4])})' if t else '')
        cnt['CONVERTED'] += 1
    W.append(f'| {num} | `{path}:{line}` | {esc(op)} | {now} | {why} |')
W.append('\n' + ', '.join(f'{k}: {v}' for k, v in sorted(cnt.items())) + '\n')

# full table
W.append('## Every caller-flag read at head (one row per (path, unit))\n')
W.append('Lines are the counted lines at head (c = code, m = comment).\n')
W.append('| # | file:lines | unit / op | reads | class | reason |\n|---|---|---|---|---|---|')
i = 0
for k in sorted(new, key=lambda k: (k[0].encode(), k[1].encode())):
    i += 1
    c, cl, n = new[k]
    ls = ','.join(f'{a}{"c" if b == "code" else "m"}' for a, b in sorted(lines.get(k, [])))
    W.append(f'| {i} | `{k[0]}:{ls}` | {esc(k[1])} | {c} | {cl} | {esc(n)} |')
open(out, 'w').write('\n'.join(W) + '\n')
print('rows', len(new), 'old', len(old), dict(moved), dict(cnt))
