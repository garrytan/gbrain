#!/usr/bin/env python3
"""Per file: added non-blank lines (leading whitespace trimmed) that exactly match a line of the mapped
main 31dafce26a file(s), vs the rest. Usage: bytecopy.py <base> <head> [path=main1,main2 ...]"""
import subprocess, sys, collections
REPO = '/code/garrytan/gbrain'; MAIN = '31dafce26a'
base, head = sys.argv[1], sys.argv[2]
mapping = {}
for a in sys.argv[3:]:
    k, v = a.split('=', 1); mapping[k] = v.split(',')
def git(*a): return subprocess.run(['git', '-C', REPO, *a], capture_output=True, text=True).stdout
def main_lines(paths):
    s = set()
    for p in paths:
        s |= {l.strip() for l in git('show', f'{MAIN}:{p}').splitlines() if l.strip()}
    return s
files = [l.split('\t') for l in git('diff', '--numstat', base, head, '--', 'src').splitlines()]
tot = collections.Counter()
for add, dele, path in files:
    if 'generated' in path: continue
    diff = git('diff', '-U0', base, head, '--', path).splitlines()
    added = [l[1:] for l in diff if l.startswith('+') and not l.startswith('+++')]
    nb = [l.strip() for l in added if l.strip()]
    ml = main_lines(mapping.get(path, [path]))
    m = sum(1 for l in nb if l in ml)
    print(f'{path}\t+{add}/-{dele}\tnonblank {len(nb)}\tmatch {m}\trest {len(nb)-m}\tblank {len(added)-len(nb)}\tvs {",".join(mapping.get(path,[path]))}')
    tot['add'] += int(add); tot['nb'] += len(nb); tot['m'] += m; tot['blank'] += len(added) - len(nb)
print(f"TOTAL +{tot['add']} nonblank {tot['nb']} match {tot['m']} rest {tot['nb']-tot['m']} blank {tot['blank']}")
