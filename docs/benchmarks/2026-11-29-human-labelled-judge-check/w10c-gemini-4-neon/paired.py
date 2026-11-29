#!/usr/bin/env python3
"""Builds W10c's paired rows from gemini-4-neon's verdicts on all 600 W10c answers (rows.ndjson, beside this file) for
the preregistered non-inferiority family. No network, no keys. --with-people puts every settled people label from
../labels.json in place of Neon's verdict, the way recount.py does for the official judge.
It refuses to overwrite files already in DIR, so it can't replace the official judge's paired rows.
python3 docs/benchmarks/2026-11-29-human-labelled-judge-check/w10c-gemini-4-neon/paired.py DIR [--with-people]"""
import json, os, sys, collections
HERE = os.path.dirname(os.path.abspath(__file__))
V = {(r['arm'], r['question_id']): r['verdict'] for r in map(json.loads, open(os.path.join(HERE, 'rows.ndjson')))}
assert len(V) == 600 and all(v in (0, 1) for v in V.values())
REF, unsettled = {}, []
if '--with-people' in sys.argv:
    VAL = {'correct': 1, 'incorrect': 0}
    L = json.load(open(os.path.join(HERE, '..', 'labels.json')))
    for name in ('longmemeval-1', 'longmemeval-2'):
        S = L['sets'][name]; a, b = S['pair']; t = S['third']
        for r in S['items']:
            x, y = VAL.get(r['labels'].get(a)), VAL.get(r['labels'].get(b))
            v = collections.Counter(c for c in (r['labels'].get(a), r['labels'].get(b), r['labels'].get(t)) if c in VAL).most_common(1)
            if x is not None and x == y: REF[(r['arm'], r['question_id'])] = x
            elif r['labels'].get(t) is not None and v and v[0][1] >= 2: REF[(r['arm'], r['question_id'])] = VAL[v[0][0]]
            else: unsettled.append((r['arm'], r['question_id']))
    unsettled = [k for k in unsettled if k in V]
    if unsettled: sys.exit(f'unsettled people labels on W10c answers, resolve them first: {unsettled}')
args = [a for a in sys.argv[1:] if not a.startswith('--')]
if len(args) != 1: sys.exit(__doc__)
out = args[0]; os.makedirs(out, exist_ok=True)
qids = sorted(q for a, q in V if a == 'w10c-sonnet55-full')
for side, (sonnet, sol) in (('a', ('w10c-sonnet55-full', 'w10c-sol-full')), ('b', ('w10a-sonnet55-notes', 'w10c-sol-currentpin'))):
    with open(os.path.join(out, f'compare-w10c-noninferiority-neon-{side}.ndjson'), 'x') as f:
        for q in qids:
            f.write(json.dumps({'question_id': q, 'correct__sonnet55': REF.get((sonnet, q), V[(sonnet, q)]), 'correct__sol': REF.get((sol, q), V[(sol, q)])}) + '\n')
for arm in ('w10c-sonnet55-full', 'w10a-sonnet55-notes', 'w10c-sol-full', 'w10c-sol-currentpin'):
    print(f'{arm}: {sum(REF.get((arm, q), V[(arm, q)]) for q in qids)} of {len(qids)}')
print(f'gate: bun eval/runner/compare.ts {out}/compare-w10c-noninferiority-neon-a.ndjson {out}/compare-w10c-noninferiority-neon-b.ndjson --family docs/benchmarks/2026-10-06-longmemeval-w10-families/w10c-noninferiority.json')
