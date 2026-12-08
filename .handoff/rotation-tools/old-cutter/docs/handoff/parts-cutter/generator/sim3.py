#!/usr/bin/env python3
"""Landing schedule with an open cap. Reads prdeps.tsv and c1path.json.
Usage: sim2.py <open_day> <landings_per_day> <review_slots> <mf_ready_day> <label>

- Day 0 is Sat Dec 5, 2026 (PST). 11064 may land from day 0, PR-A, PR-B and PR-8 from max(1, open_day - 1); part PRs open from <open_day>
  (5.1a opens only after the regenerated manifest's section 11 is green).
- At most OPEN_CAP (8) PRs are open and unlanded at once; PRs open in manifest order as room frees up.
- A PR lands no earlier than <review_slots> landing slots after it opens, and not in the same slot as a PR it
  depends on (the next slot at the earliest, so it can rebase on the landed head).
- <landings_per_day> landing slots a day, spread from 8:00 to 22:00 PST.
- MF-1 and MF-2 are code-ready on <mf_ready_day>; 9.1 and 9.2 depend on both. C1-proof depends on every PR on the
  fresh-init path (c1path.json).
"""
import sys, os, json, datetime as dt

open_day, per_day, review, mf_day, label = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4]), sys.argv[5]
OPEN_CAP = int(os.environ.get("OPEN_CAP", "8"))
W = os.environ.get("SIMDIR", ".")
rows = [l.rstrip("\n").split("\t") for l in open(f"{W}/prdeps.tsv")]
deps = {r[0]: [d for d in r[2].split(",") if d] for r in rows}
# SIZE_REVIEW=K: one more review slot per K A1 above the first K (prdeps column 4 = A1); 0 = off
import math
SK = int(os.environ.get("SIZE_REVIEW", "0"))
a1 = {r[0]: int(r[3]) if len(r) > 3 and r[3].isdigit() else 0 for r in rows}
rv = lambda p: review + (max(0, math.ceil(a1.get(p, 0) / SK) - 1) if SK else 0)
order = ["11064"] + [r[0] for r in rows] + ["MF-1", "MF-2"]
deps["11064"] = []; deps["MF-1"] = []; deps["MF-2"] = []
# C1_DEPS=all (default): the p4 census shows the C1 proof's Rust arm passes only on the full chain (it fails on 5.1i),
# so C1-proof depends on every part PR. C1_DEPS=path restores the old model (only the fresh-init path).
if "C1-proof" in deps and os.environ.get("C1_DEPS", "all") == "all":
    deps["C1-proof"] = [r[0] for r in rows if r[0] != "C1-proof"]
elif "C1-proof" in deps and os.path.exists(f"{W}/c1path.json"):
    deps["C1-proof"] = [p for p in json.load(open(f"{W}/c1path.json"))["path"] if p in deps]
# C1-proof is queued right after the last PR it depends on
if "C1-proof" in deps and deps["C1-proof"]:
    order.remove("C1-proof"); order.insert(max(order.index(q) for q in deps["C1-proof"]) + 1, "C1-proof")
for p in order:
    if p.startswith("9.1") or p.startswith("9.2"):
        deps[p] = deps.get(p, []) + ["MF-1", "MF-2"]
ready = {}
for p in order:
    if p == "11064": ready[p] = 0
    elif p in ("PR-A", "PR-B", "PR-8"): ready[p] = max(1, open_day - 1)  # each needs a master merge, the cheap tier, cargo check and init first
    elif p.startswith("MF"): ready[p] = mf_day
    else: ready[p] = open_day
hours = [round(8 + i * 14 / per_day) for i in range(per_day)]
slots = [(d, h) for d in range(0, 90) for h in hours]
opened, landed = {}, {}
for si, (d, h) in enumerate(slots):
    if len(landed) == len(order): break
    # open as room allows (MF PRs are tracked outside the cap: they are other lanes' work)
    for p in order:
        if p.startswith("MF") and p not in opened and d >= ready[p]: opened[p] = si
    for p in order:
        if p.startswith("MF") or p in opened or d < ready[p]: continue
        if sum(1 for q in opened if q not in landed and not q.startswith("MF")) >= OPEN_CAP: break
        opened[p] = si
    # land one PR this slot: the first open PR whose deps landed in an earlier slot and whose review time passed
    for p in sorted(order, key=lambda q: not q.startswith("MF")):
        if p in landed or p not in opened: continue
        if si - opened[p] < (0 if p.startswith("MF") else rv(p)): continue
        if all(q in landed and landed[q][0] < si for q in deps[p]):
            landed[p] = (si, d, h); break
base = dt.date(2026, 12, 5)
fmt = lambda d, h: f"{(base + dt.timedelta(days=d)).strftime('%a %b %d')} {h}:00 PST"
unl = [p for p in order if p not in landed]
print(label, "unlanded:", unl)
last = {}
for p, (si, d, h) in landed.items():
    import re
    part = "5.1" if re.fullmatch(r"5\.1[a-z]", p) else (p.split(".")[0] if "." in p else p)
    last[part] = max(last.get(part, (0, 0, 0)), (si, d, h))
for part in ["PR-A", "PR-B", "PR-8", "5.1", "5", "6", "7", "MF-1", "MF-2", "8", "9", "C1-proof"]:
    if part in last: print(f"  {part}: {fmt(last[part][1], last[part][2])}")
with open(f"{W}/sim3-{label}.tsv", "w") as f:
    for p in order:
        si, d, h = landed.get(p, (0, 99, 0)); f.write(f"{p}\t{(base + dt.timedelta(days=d)).isoformat()}\t{h}\n")
