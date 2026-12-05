#!/usr/bin/env python3
"""Landing schedule model. Reads prdeps.tsv. Usage: sim.py <slots_per_day> <gap_slots> <extra_days_per_pr> <label>"""
import sys, datetime as dt, collections
per_day, gap, extra, label = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
import os
W = os.environ.get("SIMDIR", ".")
rows = [l.rstrip("\n").split("\t") for l in open(f"{W}/prdeps.tsv")]
deps = {r[0]: [d for d in r[2].split(",") if d] for r in rows}
order = [r[0] for r in rows]
order = ["11064"] + order + ["MF-1", "MF-2"]
deps["11064"] = []; deps["MF-1"] = []; deps["MF-2"] = []
# C1-proof (the fresh-init proof test) lands after every PR on the fresh-init path (c1path.json)
import json as _j
if "C1-proof" in deps and os.path.exists(f"{W}/c1path.json"):
    deps["C1-proof"] = [p for p in _j.load(open(f"{W}/c1path.json"))["path"] if p in deps or p.startswith("MF")]
for p in order:
    if p.startswith("9.1") or p.startswith("9.2"):
        deps[p] = deps.get(p, []) + ["MF-1", "MF-2"]
# earliest day a PR may land (day 0 = Sat Dec 5)
ready_day = {}
for p in order:
    if p in ("11064", "PR-A", "PR-B", "PR-8"): ready_day[p] = 0
    elif p.startswith("MF"): ready_day[p] = 4 + extra  # code ready Wed Dec 9
    else: ready_day[p] = 1 + extra  # part PRs open Sun Dec 6
hours = [round(8 + i * 14 / per_day) for i in range(per_day)]
slots = [(d, h) for d in range(0, 60) for h in hours]
landed = {}; slot_i = {}
pending = list(order)
si = 0
while pending and si < len(slots):
    d, h = slots[si]
    for p in pending:
        if d < ready_day[p]: continue
        if all(q in landed and si - slot_i[q] >= gap for q in deps[p]):
            landed[p] = (d, h); slot_i[p] = si; pending.remove(p); break
    si += 1
base = dt.date(2026, 12, 5)
last = {}
for p, (d, h) in landed.items():
    part = p.split(".")[0] if "." in p else p
    last[part] = max(last.get(part, (0, 0)), (d, h))
print(label, "unlanded:", pending)
for part in ["11064", "PR-A", "PR-B", "PR-8", "5", "6", "7", "MF-2", "MF-1", "8", "9", "C1-proof"]:
    d, h = last[part]
    print(f"  {part}: {(base + dt.timedelta(days=d)).strftime('%a %b %d')} {h}:00 PST")
with open(f"{W}/sim-{label}.tsv", "w") as f:
    for p in order:
        d, h = landed.get(p, (99, 0)); f.write(f"{p}\t{(base + dt.timedelta(days=d)).isoformat()}\t{h}\n")
