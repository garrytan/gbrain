#!/usr/bin/env python3
"""Recounts every number on the human-labelled judge check page from labels.json and the published runs' committed rows.
No network, no keys. --write-w10c DIR writes the W10c paired rows with people's labels in place of the judge's, for
eval/runner/compare.ts and the preregistered non-inferiority family.
python3 docs/benchmarks/2026-11-29-human-labelled-judge-check/recount.py [--write-w10c DIR]"""
import json, os, sys, random, math, collections, itertools
HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, 'labels.json')))
VAL = {'correct': 1, 'incorrect': 0, 'full': 1, 'partial': 0.5, 'absent': 0}
JV = {'FULL': 1, 'PARTIAL': 0.5, 'ABSENT': 0}
def kappa(pairs, three):
    pairs = [(x, y) for x, y in pairs if x is not None and y is not None]; n = len(pairs)
    if not n: return None
    cats = sorted({v for p in pairs for v in p}); w = (lambda x, y: 1 - abs(x - y)) if three else (lambda x, y: float(x == y))
    po = sum(w(x, y) for x, y in pairs) / n; px = collections.Counter(x for x, _ in pairs); py = collections.Counter(y for _, y in pairs)
    pe = sum(px[i] / n * py[j] / n * w(i, j) for i in cats for j in cats)
    return 1.0 if pe == 1 else (po - pe) / (1 - pe)
def boot(fn, rows, cluster, draws=2000, seed=20261124):
    cl = collections.defaultdict(list)
    for r in rows: cl[cluster(r)].append(r)
    ks = list(cl); rng = random.Random(seed); vs = []
    for _ in range(draws):
        v = fn([r for c in (rng.choice(ks) for _ in ks) for r in cl[c]])
        if v is not None: vs.append(v)
    vs.sort(); return [round(vs[int(0.025 * len(vs))], 3), round(vs[int(0.975 * len(vs)) - 1], 3)]
def wilson(k, n):
    if not n: return None
    p = k / n; z = 1.96; d = 1 + z * z / n; c = p + z * z / (2 * n); h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return [round((c - h) / d, 3), round((c + h) / d, 3)]
def mcnemar(b, c):
    n = b + c; k = min(b, c); return min(1.0, 2 * sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n)
def gap(b, c, n):
    d = (b - c) / n; se = math.sqrt(b + c - (b - c) ** 2 / n) / n; return round(100 * d, 1), round(100 * (d - 1.96 * se), 1), round(100 * (d + 1.96 * se), 1)
TOTALS = {}
for name, S in D['sets'].items():
    three = name == 'session-pages'; a, b = S['pair']; t = S['third']; rows = S['items']
    cluster = (lambda r: r.get('question_id') or r.get('question') or (r['page'] + ':' + r['transcript']))
    for r in rows:
        x, y, z = (VAL.get(r['labels'].get(c)) for c in (a, b, t))
        if x is not None and x == y: r['ref'] = x
        elif r['labels'].get(t) is not None:
            votes = collections.Counter(v for v in (r['labels'].get(a), r['labels'].get(b), r['labels'][t]) if v != 'cant').most_common(1)
            r['ref'] = VAL[votes[0][0]] if votes and votes[0][1] >= 2 else None
        else: r['ref'] = None
    both = [r for r in rows if VAL.get(r['labels'][a]) is not None and VAL.get(r['labels'][b]) is not None]
    hk = lambda s: kappa([(VAL[r['labels'][a]], VAL[r['labels'][b]]) for r in s], three)
    print(f'\n== {name}: {len(rows)} items; people {a} vs {b} on {len(both)}: agree {sum(r["labels"][a] == r["labels"][b] for r in both) / len(both):.3f}, kappa {hk(both):.3f} {boot(hk, both, cluster)}' + (f', unweighted {kappa([(VAL[r["labels"][a]], VAL[r["labels"][b]]) for r in both], False):.3f}' if three else '') + f'; reference labels {sum(r["ref"] is not None for r in rows)}')
    judges = sorted({j for r in rows for j in r['judges']}) + ['new: ' + m for m in sorted({m for r in rows for m in r['new_judges']})]
    for j in judges:
        get = (lambda r, j=j: r['new_judges'].get(j[5:])) if j.startswith('new: ') else (lambda r, j=j: (JV.get(r['judges'].get(j), r['judges'].get(j)) if three else r['judges'].get(j)))
        ps = [r for r in rows if get(r) is not None and r['ref'] is not None]
        if not ps: continue
        f = lambda s: kappa([(get(r), r['ref']) for r in s], three)
        line = f'  {j:44s} n={len(ps):3d} kappa {f(ps):.3f} {boot(f, ps, cluster)}'
        if three:
            bias = lambda s: sum(get(r) - r['ref'] for r in s) / len(s) if s else None
            line += f'  judge minus people {bias(ps):+.3f} {boot(bias, ps, cluster)}'
        else:
            fp = [r for r in ps if get(r) == 1]; ff = [r for r in ps if get(r) == 0]
            kfp = sum(r['ref'] == 0 for r in fp); kff = sum(r['ref'] == 1 for r in ff)
            nc = [r for r in ps if not r.get('clarified')]
            line += f'  false pass {kfp}/{len(fp)} {wilson(kfp, len(fp))}, false fail {kff}/{len(ff)} {wilson(kff, len(ff))}, without clarified n={len(nc)} kappa {kappa([(get(r), r["ref"]) for r in nc], False):.3f}'
        print(line)
    if name.startswith('longmemeval'):
        P = collections.defaultdict(dict)
        for r in rows:
            for st in r['strata']:
                if st.startswith('D:'): P[st[2:]][r['question_id']] = P[st[2:]].get(r['question_id'], {}) | {r['arm']: r}
        for comp, qs in sorted(P.items()):
            arms = sorted({x for v in qs.values() for x in v}); jb = jc = pb = pc = 0; unres = 0
            for v in qs.values():
                if len(v) != 2: unres += 1; continue
                rx, ry = v[arms[0]], v[arms[1]]; o = 'gpt-4o-2024-08-06 (official)'
                jb += rx['judges'][o] > ry['judges'][o]; jc += ry['judges'][o] > rx['judges'][o]
                if rx['ref'] is None or ry['ref'] is None: unres += 1; continue
                pb += rx['ref'] > ry['ref']; pc += ry['ref'] > rx['ref']
            print(f'  pairs {comp}: {arms[0]} ahead / {arms[1]} ahead, judge {jb}/{jc}, people {pb}/{pc}, unresolved {unres}')
            T = TOTALS.setdefault(comp, dict(arms=arms, judge=[0, 0], people=[0, 0], unresolved=[]))
            T['judge'][0] += jb; T['judge'][1] += jc; T['people'][0] += pb; T['people'][1] += pc
            for v in qs.values():
                if len(v) == 2 and (v[arms[0]]['ref'] is None or v[arms[1]]['ref'] is None): T['unresolved'].append(v)
        sl = [r for r in rows if any(s in ('C', 'C:abs') for s in r['strata']) and r['ref'] is not None]
        print(f'  balanced slice of answers no comparison turns on: {len(sl)}, official judge disagrees with people on {sum(r["judges"]["gpt-4o-2024-08-06 (official)"] != r["ref"] for r in sl)}')
    if name == 'changing-facts-dev':
        cur = collections.defaultdict(lambda: [0, 0])
        for r in rows:
            if r['stratum'][:2] in ('s1', 's2', 's3', 's4', 's5') and r['ref'] is not None:
                c = cur[(next(iter(r['judges'])), r['system'])]; c[0] += next(iter(r['judges'].values())) - r['ref']; c[1] += 1
        for (j, s), (d, n) in sorted(cur.items()): print(f'  current facts, {j} on {s}: judge minus people {d:+d} of {n}')
    if three:
        g = [r for r in rows if r['page'] == 'dream' and 'claude-sonnet-4-6 prompt v1' in r['judges'] and r['ref'] is not None]
        p = [r for r in rows if r['page'] == 'plain' and 'claude-sonnet-4-6 prompt v2' in r['judges'] and r['ref'] is not None]
        bias = lambda s, v: sum(JV[r['judges']['claude-sonnet-4-6 prompt ' + v]] - r['ref'] for r in s) / len(s)
        gs = set(map(id, g))
        def diff(s):
            sg = [r for r in s if id(r) in gs]; sp = [r for r in s if id(r) not in gs]
            return bias(sg, 'v1') - bias(sp, 'v2') if sg and sp else None
        print(f'  judge bias, gbrain-style pages (v1) minus plain pages (v2), resampling whole transcripts: {diff(g + p):+.3f} {boot(diff, g + p, lambda r: r["transcript"], seed=7)}')
        agreed = [r for r in rows if r['labels'][a] == r['labels'][b] and r['labels'].get(t) is not None]
        print(f'  third labeller {t} on items the first two agreed on: matches {sum(r["labels"][t] == r["labels"][a] for r in agreed)} of {len(agreed)}')
        for page, v in (('dream', 'v1'), ('plain', 'v2'), ('dream', 'v2')):
            ps = [r for r in rows if r['page'] == page and ('claude-sonnet-4-6 prompt ' + v) in r['judges'] and r['ref'] is not None]
            f = lambda s: bias(s, v)
            print(f'  claude-sonnet-4-6 prompt {v} on {page} pages minus people: n={len(ps)} {f(ps):+.3f} {boot(f, ps, cluster)}')
            ps = [r for r in rows if r['page'] == page and ('claude-sonnet-4-6 prompt ' + v) in r['judges'] and r['new_judges'].get('panel') is not None]
            f = lambda s: kappa([(JV[r['judges']['claude-sonnet-4-6 prompt ' + v]], r['new_judges']['panel']) for r in s], True)
            print(f'  claude-sonnet-4-6 prompt {v} on {page} pages against the model panel: n={len(ps)} kappa {f(ps):.3f} {boot(f, ps, cluster, seed=7)}')

QUESTIONS = {'w10a-vs-hybrid': 500, 'w10a-vs-whole': 500, 'w10b-opus-vs-hybrid': 500, 'w10c-sonnet': 150, 'w10c-sol': 150}
UNLABELLED = {'w10a-vs-whole': (0, 1)}
print('\n== paired comparisons, people labels only from each comparison\'s own disagreeing pairs (questions per run from the')
print('   published pages; pairs the judge graded alike keep its verdict; one whole-history pair the judge split was not in the')
print('   sample and keeps its verdict)')
for comp, T in sorted(TOTALS.items()):
    n = QUESTIONS[comp]; ub, uc = UNLABELLED.get(comp, (0, 0))
    jb, jc = T['judge'][0] + ub, T['judge'][1] + uc
    lo = hi = (T['people'][0] + ub, T['people'][1] + uc)
    for v in T['unresolved']:
        x, y = v[T['arms'][0]], v[T['arms'][1]]
        known = x if x['ref'] is not None else y
        if known is x: hi = (hi[0] + (1 if known['ref'] == 1 else 0), hi[1] + (1 if known['ref'] == 0 else 0))
        else: hi = (hi[0] + (1 if known['ref'] == 0 else 0), hi[1] + (1 if known['ref'] == 1 else 0))
    people = [lo] if hi == lo else [lo, hi]
    print(f'  {comp} ({T["arms"][0]} ahead to {T["arms"][1]} ahead): judge {jb} to {jc}, gap {gap(jb, jc, n)}, p = {mcnemar(jb, jc):.4f}; people ' + '; '.join(f'{b} to {c}, gap {gap(b, c, n)}, p = {mcnemar(b, c):.4f}' for b, c in people))

B = os.path.join(HERE, '..')
ROWS = {'w10a-sonnet55-notes': '2026-10-07-longmemeval-w10a-current-pin', 'w10b-opus55-notes': '2026-10-07-longmemeval-w10b-reader-replay',
        'rb-sonnet55-hybrid5': '2026-11-17-readme-baselines/longmemeval', 'rb-opus55-hybrid5': '2026-11-17-readme-baselines/longmemeval',
        'rb-sonnet55-full': '2026-11-17-readme-baselines/longmemeval', 'w10c-sonnet55-full': '2026-10-07-longmemeval-w10c-full-context',
        'w10c-sol-full': '2026-10-07-longmemeval-w10c-full-context', 'w10c-sol-currentpin': '2026-10-07-longmemeval-w10c-full-context'}
JUDGE = {arm: {r['question_id']: r['correct_official'] for r in map(json.loads, open(os.path.join(B, d, 'arms', arm, 'rows.ndjson')))} for arm, d in ROWS.items()}
COMPS = {'w10a-vs-hybrid': ('rb-sonnet55-hybrid5', 'w10a-sonnet55-notes'), 'w10a-vs-whole': ('rb-sonnet55-full', 'w10a-sonnet55-notes'),
         'w10b-opus-vs-hybrid': ('rb-opus55-hybrid5', 'w10b-opus55-notes'), 'w10c-sonnet': ('w10a-sonnet55-notes', 'w10c-sonnet55-full'),
         'w10c-sol': ('w10c-sol-currentpin', 'w10c-sol-full')}
REF = {(r['arm'], r['question_id']): r['ref'] for name in ('longmemeval-1', 'longmemeval-2') for r in D['sets'][name]['items']}
def verdicts(arm, qids):
    v = {q: REF.get((arm, q), JUDGE[arm][q]) for q in qids}
    return v, sorted(q for q in qids if (arm, q) in REF and REF[(arm, q)] is None)
print('\n== paired comparisons, every settled people label on an answer in the comparison, wherever it was labelled (answers')
print('   nobody labelled keep the judge\'s verdict; answers all three people could not settle are tried both ways)')
for comp, (x, y) in sorted(COMPS.items()):
    qids = sorted(JUDGE[y]); n = len(qids); assert n == QUESTIONS[comp]
    vx, ux = verdicts(x, qids); vy, uy = verdicts(y, qids)
    jb = sum(JUDGE[x][q] > JUDGE[y][q] for q in qids); jc = sum(JUDGE[y][q] > JUDGE[x][q] for q in qids)
    labelled = sum((a, q) in REF for a in (x, y) for q in qids); flipped = sum(REF.get((a, q)) is not None and REF[(a, q)] != JUDGE[a][q] for a in (x, y) for q in qids)
    out = set()
    for fill in itertools.product((0, 1), repeat=len(ux) + len(uy)):
        fx = dict(vx, **dict(zip(ux, fill[:len(ux)]))); fy = dict(vy, **dict(zip(uy, fill[len(ux):])))
        out.add((sum(fx[q] > fy[q] for q in qids), sum(fy[q] > fx[q] for q in qids)))
    print(f'  {comp} ({x} ahead to {y} ahead): judge {jb} to {jc}; {labelled} answers labelled, {flipped} differ from the judge; people ' + '; '.join(f'{b} to {c}, gap {gap(b, c, n)}, p = {mcnemar(b, c):.4f}' for b, c in sorted(out)))
if '--write-w10c' in sys.argv:
    out = sys.argv[sys.argv.index('--write-w10c') + 1]; os.makedirs(out, exist_ok=True)
    qids = sorted(JUDGE['w10c-sonnet55-full'])
    for side, arms in (('a', ('w10c-sonnet55-full', 'w10c-sol-full')), ('b', ('w10a-sonnet55-notes', 'w10c-sol-currentpin'))):
        (vs, us), (vl, ul) = verdicts(arms[0], qids), verdicts(arms[1], qids); assert not us and not ul
        with open(os.path.join(out, f'compare-w10c-noninferiority-{side}.ndjson'), 'w') as f:
            for q in qids: f.write(json.dumps({'question_id': q, 'correct__sonnet55': vs[q], 'correct__sol': vl[q]}) + '\n')
    print(f'\nwrote {out}; gate: bun eval/runner/compare.ts {out}/compare-w10c-noninferiority-a.ndjson {out}/compare-w10c-noninferiority-b.ndjson --family docs/benchmarks/2026-10-06-longmemeval-w10-families/w10c-noninferiority.json')
