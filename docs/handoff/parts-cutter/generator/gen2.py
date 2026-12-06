#!/usr/bin/env python3
"""Write the regenerated manifest. Usage: gen2.py <workdir> <old-manifest.md> <out.md> <units-out.tsv>
Reads graph.json, placement.json, prdeps.tsv, prs.txt, sim2-*.tsv, proof.tsv, crosscheck.tsv, notes.json from <workdir>."""
import json, sys, collections, re, os
W, OLD, OUT, UNITS = sys.argv[1:5]
g = json.load(open(f"{W}/graph.json")); pl = json.load(open(f"{W}/placement.json"))
pr_of = pl["pr_of"]; prs = pl["prs"]; N = {n["id"]: n for n in g["nodes"]}
notes = json.load(open(f"{W}/notes.json"))
deps = {l.split("\t")[0]: l.rstrip("\n").split("\t") for l in open(f"{W}/prdeps.tsv")}
sims = {k: dict((l.split("\t")[0], l.split("\t")[1] + " " + l.rstrip("\n").split("\t")[2] + ":00") for l in open(f"{W}/sim2-{k}.tsv")) for k in ("best", "mid", "worst")}
import datetime
def pst(v):
    try: dt = datetime.datetime.strptime(v, "%Y-%m-%d %H:%M")
    except ValueError: return v
    return f"{dt:%a %b} {dt.day} {dt:%H:%M} PST"
sims = {k: {p: pst(v) for p, v in m.items()} for k, m in sims.items()}
c1 = json.load(open(f"{W}/c1path.json"))
if "C1-proof" in deps and c1.get("path"):
    last = c1["path"][-1]
    deps["C1-proof"] = ["C1-proof", str(int(deps[last][1]) + 1), last] + deps["C1-proof"][3:]
proof = {}
if os.path.exists(f"{W}/proof.tsv"):
    for l in open(f"{W}/proof.tsv"):
        t = l.rstrip("\n").split("\t"); proof[t[0]] = t[1:]
old = open(OLD).read()
def section(title_prefix):
    m = re.search(r"^## " + re.escape(title_prefix) + r".*?(?=^## )", old, re.S | re.M)
    return m.group(0) if m else ""
TOPIC = {"PR-A": "Backup round-trip test fix (test only)", "PR-B": "Split the macOS Rust addon pool into two parallel cells (CI only)",
         "PR-8": "Doctor search skips purge-marked pages on every engine (nightly #8)",
         "C1-proof": "Fresh `gbrain init --rust` proof test and its CI step (test and CI only)"}
# title: the most common old topic among a PR's files
oldtitle = {}
for m in re.finditer(r"^### ([\w.\-]+): (.*)$", old, re.M): oldtitle[m.group(1)] = re.sub(r" \(\d+ of \d+\)$", "", m.group(2))
labels = dict(l.rstrip("\n").split("\t") for l in open(f"{W}/labels.tsv"))
files_of = collections.defaultdict(list); units_of = collections.defaultdict(list)
a1 = collections.Counter(); tl = collections.Counter()
for i, n in N.items():
    p = pr_of[i]; a1[p] += n["a1"]; tl[p] += n["test"]
    if i.startswith("F:"): files_of[p].append(i[2:])
for k, nid in g["unitNode"]:
    path, key = k.split("\u0000", 1); units_of[pr_of[nid]].append((path, key))
def title(p):
    if p in TOPIC: return TOPIC[p]
    c = collections.Counter(oldtitle.get(labels.get(f), "") for f in files_of[p] if f.startswith("src/") and labels.get(f) in oldtitle)
    base = c.most_common(1)[0][0] if c and c.most_common(1)[0][0] else "Rust engine shared members and hub entries"
    fam = [q for q in prs if q[:-1] == p[:-1] and q[-1].isalpha() and p[-1].isalpha() and p[0].isdigit()]
    if len(fam) > 1: base += f" ({p[:-1]} part {fam.index(p) + 1} of {len(fam)})"
    return base
L = []; w = L.append
w("# Rust engine landing: parts 5 to 9 manifest")
w("")
w("This file is the split for the parallel part sessions. It is generated, with member edges, from the trees named below. Do not hand-edit the lists: regenerate. Cut every PR with the tool in section 12 (`cut <id>`); do not build your own cutter.")
w("")
w("## 1. Refs and rules")
w("")
for line in notes["refs"]: w("- " + line)
w("")
w("## 2. PRs")
w("")
w("Chain order is the order of this table. `cut <id>` builds master + every PR up to and including `<id>`. Level = longest chain of PRs under it (0 = needs nothing but master). A1 = non-test source lines added, hub entries included (no separate hub share). Proof = the runtime proof of that cut: tsc, cargo check, addon build, `gbrain init` on PGLite and Rust, its own parity tests (section 11). Dates are the model in section 8 (best / middle / worst).")
w("")
w("| id | title | level | depends on | files | hub units | A1 | test lines | proof | lands best / middle / worst |")
w("|---|---|---:|---|---:|---:|---:|---:|---|---|")
for p in prs:
    d = deps.get(p, [p, "0", ""])
    pf = proof.get(p, ["not run"])
    w(f"| {p} | {title(p)} | {d[1]} | {d[2].replace(',', ', ') or '-'} | {len(files_of[p])} | {len(units_of[p])} | {a1[p]} | {tl[p]} | {pf[0]} | {sims['best'].get(p, '-')} / {sims['mid'].get(p, '-')} / {sims['worst'].get(p, '-')} |")
for extra in notes.get("extra_rows", []): w(extra)
w("")
for s in ("3.", "4.", "5."):
    sec = section(s)
    if sec: w(sec.rstrip("\n")); w("")
w("## 6. Per-PR file lists")
w("")
w("Whole files per PR (path, A1, test lines). Hub files are cut by unit: the units each PR adds are listed in `docs/handoff/parts-cutter/cut-plan.json` (field `hubs`) and in `docs/handoff/parts-5-9-units.tsv` (pr, file, unit). The cut tool applies both.")
w("")
for p in prs:
    w(f"### {p}: {title(p)}")
    w("")
    w(f"Depends on: {deps.get(p, [p, '0', ''])[2].replace(',', ', ') or 'master only'}. Files {len(files_of[p])}, hub units {len(units_of[p])}, A1 {a1[p]}, test lines {tl[p]}.")
    w("")
    if files_of[p]:
        w("```")
        for f in sorted(files_of[p]): n = N["F:" + f]; w(f"{f}\t{n['a1']}\t{n['test']}")
        w("```")
    hc = collections.Counter(path for path, _ in units_of[p])
    if hc:
        w("")
        w("Hub units: " + "; ".join(f"{path} ({c})" for path, c in sorted(hc.items())))
    w("")
with open(UNITS, "w") as fh:
    fh.write("pr\tfile\tunit\n")
    for p in prs:
        for path, key in sorted(units_of[p]): fh.write(f"{p}\t{path}\t{key}\n")
for key in ("sec7", "sec8", "sec9", "sec10", "sec11", "sec12", "sec13", "sec14"):
    if key == "sec9":
        w("## 9. Earlier gap report (retired)"); w("")
        w("The gap report kept in manifest 5ab084ec85 (its section 9) counted rust-engine/main 83708b45d0 against master 5c655c0417 and used the first capability cut. It is retired: section 1 gives the current refs and gap, and section 2 gives the current PRs. Read the old text with `git show 5ab084ec85:docs/handoff/parts-5-9-manifest.md`.")
        w(""); continue
    for line in notes.get(key, []): w(line)
    if notes.get(key): w("")
open(OUT, "w").write("\n".join(L) + "\n")
print("wrote", OUT, len(L), "lines")
