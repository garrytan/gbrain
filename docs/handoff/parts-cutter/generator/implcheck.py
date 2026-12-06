#!/usr/bin/env python3
"""Every bundle member's implementation lands no later than its declaration. Usage: implcheck.py <workdir> [members...]"""
import json, sys, re, os
W = sys.argv[1]
g = json.load(open(f"{W}/graph.json")); pl = json.load(open(f"{W}/placement.json")); pr_of = pl["pr_of"]; prs = pl["prs"]
ix = {p: i for i, p in enumerate(prs)}
N = {n["id"]: n for n in g["nodes"]}
unit_of = {}
for k, nid in g["unitNode"]:
    p, key = k.split("\u0000", 1); unit_of.setdefault(p, []).append((key, nid))
SM = "src/core/rust-engine/store-members/"
bad = 0; checked = 0
want = set(sys.argv[2:])
for nid, n in N.items():
    if not nid.startswith("B:"): continue
    K = nid[2:]
    if want and K not in want: continue
    for d, r in n["deps"]:
        if not r.startswith("implementation of"): continue
        checked += 1
        if ix[pr_of[d]] > ix[pr_of[nid]]: bad += 1; print("LATE", K, pr_of[nid], d, pr_of[d])
    # unit-cut wrapper: the member's own unit is in the bundle by construction
    if want:
        files = sorted(f for f in n["files"] if f.startswith(SM))
        impl = [(d, pr_of[d]) for d, r in n["deps"] if r.startswith("implementation of")]
        print(K, "decl", pr_of[nid], "wrapper-units-in-bundle", files, "impl-deps", impl)
print("checked", checked, "late", bad)
