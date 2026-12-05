#!/usr/bin/env python3
"""Compare the part 6 member-edge list (232 rows) with the regenerated placement. Usage: crosscheck.py <workdir> <out.tsv>"""
import json, sys, collections
W, OUT = sys.argv[1:3]
g = json.load(open(f"{W}/graph.json")); pl = json.load(open(f"{W}/placement.json")); pr_of = pl["pr_of"]; prs = pl["prs"]
pidx = {p: i for i, p in enumerate(prs)}
N = {n["id"]: n for n in g["nodes"]}
deps = {i: dict(n["deps"]) for i, n in N.items()}
for l in open(f"{W}/overrides.tsv"):
    t = l.rstrip("\n").split("\t")
    if t[0] == "edge" and t[1] in N and t[2] in N: deps[t[1]][t[2]] = t[3]
imp = collections.defaultdict(dict)
for a, ds in deps.items():
    for b, w in ds.items(): imp[b][a] = w
old = {}
for l in open(f"{W}/labels.tsv"):
    p, o = l.rstrip("\n").split("\t"); old[p] = o
# old PR -> new PR holding most of its lines
w = collections.defaultdict(collections.Counter)
for i, n in N.items():
    if i.startswith("F:") and i.startswith("F:src/") and old.get(i[2:]) in g["ORDER"]: w[old[i[2:]]][pr_of[i]] += n["a1"] + 1
newof = {o: c.most_common(1)[0][0] for o, c in w.items()}
rows = [l.rstrip("\n").split("\t") for l in open(f"{W}/p6.tsv")][1:]
out = []; tally = collections.Counter()
hub_paths = set(g["hubs"])
for r in rows:
    kind, f, o, need = r[0], r[1], r[2], r[3]
    if f in hub_paths:
        units = [k for k in (u for u, _ in g["unitNode"]) if k.startswith(f + "\u0000")]
        placed = sorted({pr_of[dict(g["unitNode"])[k]] for k in units}, key=lambda p: pidx[p])
        verdict = "split" ; why = f"cut by unit/case across {', '.join(placed)}" if placed else "no changed unit"
        tally[verdict] += 1; out.append((kind, f, o, need, ",".join(placed), verdict, why)); continue
    nid = "F:" + f
    if nid not in N: tally["absent"] += 1; out.append((kind, f, o, need, "-", "absent", "not a gap file at 5e789287d6 (unchanged or deleted)")); continue
    P = pr_of[nid]
    fam = [p for p in prs if p == need or (p.startswith(need) and p[len(need):].isalpha())]
    tgt = (fam[-1] if kind == "source" else fam[0]) if fam else newof.get(need)
    if kind == "source":
        ok = tgt is not None and pidx[P] <= pidx[tgt]
        # what sets P: the earliest importer
        ims = sorted(imp[nid].items(), key=lambda kv: pidx[pr_of[kv[0]]])
        why = f"earliest user {ims[0][0][:90]} in {pr_of[ims[0][0]]} ({ims[0][1][:80]})" if ims else "no user: placed as early as its own needs allow"
    else:
        ok = tgt is not None and pidx[P] >= pidx[tgt]
        ds = sorted(deps[nid].items(), key=lambda kv: -pidx[pr_of[kv[0]]])
        why = f"latest need {ds[0][0][:90]} in {pr_of[ds[0][0]]} ({ds[0][1][:80]})" if ds else "no gap need"
    if not ok:
        # a "needs" member whose declaration is unchanged on master is not a typecheck edge
        why = "differs: " + why
    verdict = "agree" if ok else "differ"
    tally[verdict] += 1
    out.append((kind, f, o, need, P, verdict, why))
with open(OUT, "w") as fh:
    fh.write("kind\tfile\tpr_5ab084ec85\tpart6_needs\tnew_pr\tverdict\treason\n")
    for r in out: fh.write("\t".join(r) + "\n")
print(dict(tally), "newof:", " ".join(f"{k}->{v}" for k, v in sorted(newof.items(), key=lambda kv: g['ORDER'].index(kv[0]))))
