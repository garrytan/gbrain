#!/usr/bin/env python3
"""Regroup cut PRs into merged PRs (cap15k ruling). Merges adjacent cuts inside one part, in chain order.
Usage: regroup.py <prs.txt> <prdeps.tsv> <c1path.json> <groups> <outdir>
<groups>: ';'-separated groups, each a ','-separated run of consecutive cut ids (chain order of prs.txt).
Writes <outdir>/prdeps.tsv (merged ids, deps, A1 in column 4), c1path.json, groups.tsv. Fails on a rule break."""
import sys, json, re, os
prs_txt, deps_tsv, c1p, spec, out = sys.argv[1:6]
os.makedirs(out, exist_ok=True)
info = {}
order = []
for l in open(prs_txt).read().splitlines()[1:]:
    f = l.split("\t"); kv = dict(x.split("=", 1) for x in f[1:])
    info[f[0]] = kv; order.append(f[0])
deps = {r.split("\t")[0]: [d for d in r.split("\t")[2].split(",") if d] for r in open(deps_tsv).read().splitlines()}
groups = [g.split(",") for g in spec.split(";")]
flat = [x for g in groups for x in g]
assert flat == order, ("groups must list every cut once, in chain order", [x for x in order if x not in flat], [x for x in flat if x not in order])
part = lambda x: x.split(".")[0] if "." in x else x
name = lambda g: g[0] if len(g) == 1 else f"{g[0]}-{g[-1]}"
gof = {}
first = {name(g): g[0] for g in groups}
for g in groups:
    if len({part(x) for x in g}) != 1: sys.exit(f"cross-part group {g}")
    for x in g: gof[x] = name(g)
rows = []
for g in groups:
    n = name(g)
    d = sorted({gof[q] for x in g for q in deps[x] if gof[q] != n}, key=lambda q: flat.index(first[q]))
    a1 = sum(int(info[x]["A1"]) for x in g); t = sum(int(info[x]["test"]) for x in g)
    rows.append((n, g, d, a1, t))
lvl = {}
for n, g, d, a1, t in rows: lvl[n] = 1 + max((lvl[q] for q in d), default=-1)
with open(f"{out}/prdeps.tsv", "w") as f:
    for n, g, d, a1, t in rows: f.write(f"{n}\t{lvl[n]}\t{','.join(d)}\t{a1}\n")
with open(f"{out}/groups.tsv", "w") as f:
    for n, g, d, a1, t in rows: f.write(f"{n}\t{g[-1]}\t{' '.join(g)}\t{a1}\t{t}\t{lvl[n]}\t{','.join(d) or '-'}\n")
c1 = json.load(open(c1p)); path = []
for x in c1["path"]:
    if gof[x] not in path: path.append(gof[x])
c1["path"] = path; json.dump(c1, open(f"{out}/c1path.json", "w"))
print(f"merged PRs={len(rows)} depth={max(lvl.values()) + 1} c1path={path}")
for n, g, d, a1, t in rows: print(f"{n}\tend={g[-1]}\tcuts={len(g)}\tA1={a1}\ttest={t}\tlevel={lvl[n]}\tdeps={','.join(d) or '-'}")
