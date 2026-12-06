#!/usr/bin/env python3
"""fixdates.py <manifest.md> <cap15k-dir>: make sections 2 and 8 use section 0's merged-PR dates.

Each cut lands with its merged PR (G1.spec groups), so its section 2 dates are that PR's
dates from sim3-size-{best,mid,worst}.tsv (the files section 0 uses). C1-proof depends on
9.4 (its Rust arm passes only on the full chain). Section 8's table reads the same files.
Rewrites the manifest in place; idempotent."""
import sys, re, datetime
F, D = sys.argv[1:3]
groups = [g.split(",") for g in open(f"{D}/G1.spec").read().strip().split(";")]
name = {}
for g in groups:
    n = g[0] if len(g) == 1 else f"{g[0]}-{g[-1]}"
    for i in g: name[i] = n
def pst(day, hour):
    dt = datetime.datetime.strptime(f"{day} {int(hour):02d}:00", "%Y-%m-%d %H:%M")
    return f"{dt:%a %b} {dt.day} {dt:%H:%M} PST"
sims = {}
for k in ("best", "mid", "worst"):
    for l in open(f"{D}/sim3-size-{k}.tsv"):
        t = l.rstrip("\n").split("\t")
        if len(t) == 3: sims.setdefault(t[0], {})[k] = pst(t[1], t[2])
def dates(merged): s = sims[merged]; return f"{s['best']} / {s['mid']} / {s['worst']}"
txt = open(F).read()
lines = txt.split("\n")
def sec(n):
    a = next(i for i, l in enumerate(lines) if l.startswith(f"## {n}."))
    b = next(i for i in range(a + 1, len(lines)) if lines[i].startswith("## "))
    return a, b
a, b = sec(2)
level = {}
for i in range(a, b):
    c = lines[i].split(" | ")
    if lines[i].startswith("| ") and len(c) >= 10 and c[0][2:] in name:
        level[c[0][2:]] = c[2]
for i in range(a, b):
    c = lines[i].split(" | ")
    if not (lines[i].startswith("| ") and len(c) >= 10 and c[0][2:] in name): continue
    cid = c[0][2:]
    if cid == "C1-proof":
        c[2] = level["C1-proof"] = str(int(level["9.4"]) + 1); c[3] = "9.4"
    c[-1] = dates(name[cid]) + " |"
    lines[i] = " | ".join(c)
a, b = sec(8)
LAST = {"PR-8": "PR-8", "5": "5.4-5.10", "6": "6.1-6.8", "7": "7.1-7.6", "MF-1": "MF-1", "MF-2": "MF-2",
        "8": "8.1-8.7", "9": "9.1-9.4", "C1-proof": "C1-proof"}
out = []
i = a
while i < b:
    l = lines[i]
    if l.startswith("Model (sim2.py"):
        out.append("Model: the dates are section 0's merged-PR dates (cutter/sim3.py on the merged prdeps, proof/cap15k/sim3-size-{best,mid,worst}.tsv; section 0 gives the arguments). A cut lands with its merged PR. C1-proof depends on 9.4: the section 11 census shows its Rust arm passes only on the full chain, not on 5.1i.")
        i += 1
        while i < b and (lines[i].startswith("- Best:") or lines[i].startswith("- Middle:") or lines[i].startswith("- Worst:")): i += 1
        continue
    m = re.match(r"^\| ([^|]+?) \| .* PST \|$", l)
    if m and m.group(1) in LAST:
        s = sims[LAST[m.group(1)]]; l = f"| {m.group(1)} | {s['best']} | {s['mid']} | {s['worst']} |"
    l = re.sub(r"^Chain depth \d+ levels", f"Chain depth {max(int(v) for v in level.values() if v.isdigit()) + 1} levels", l)
    l = re.sub(r"C1-proof can land right after [0-9a-z.]+\.", "C1-proof itself depends on 9.4 (section 0).", l)
    out.append(l); i += 1
lines[a:b] = out
new = "\n".join(lines)
if new != txt: open(F, "w").write(new)
print("fixdates: changed" if new != txt else "fixdates: unchanged")
