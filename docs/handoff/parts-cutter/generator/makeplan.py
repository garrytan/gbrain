#!/usr/bin/env python3
"""Write cut-plan.json from graph.json + placement.json. Usage: makeplan.py <workdir> <master> <merged> <out>"""
import json, sys
W, master, merged, out = sys.argv[1:5]
g = json.load(open(f"{W}/graph.json")); pl = json.load(open(f"{W}/placement.json"))
pr_of = pl["pr_of"]
files, hubs = {}, {}
for n in g["nodes"]:
    if n["id"].startswith("F:"): files[n["id"][2:]] = pr_of[n["id"]]
for k, nid in g["unitNode"]:
    p, key = k.split("\u0000", 1)
    hubs.setdefault(p, {})[key] = pr_of[nid]
for p in g["hubs"]: hubs.setdefault(p, {})
status = [l.rstrip("\n").split("\t") for l in open(f"{W}/gap-status.tsv") if l.strip()]
master_only = sorted(p for s, p in status if p not in files and p not in hubs)
import subprocess
G = lambda *a: subprocess.run(["git", "-C", "/var/tmp/trunk2/ms7", *a], capture_output=True, text=True, check=True).stdout.strip()
overrides = {"PR-A": {}}
commit = G("rev-parse", "f9f9671207")
for nm in G("diff", "--name-only", commit + "^", commit).split():
    assert G("rev-parse", f"{commit}^:{nm}") == G("rev-parse", f"{master}:{nm}"), nm  # PR-A is cut on master's copy
    overrides["PR-A"][nm] = G("rev-parse", f"{commit}:{nm}")  # blob of the PR-A version
prs = pl["prs"] if "PR-A" in pl["prs"] else ["PR-A"] + pl["prs"]
json.dump({"mergeOf": ["6c3983265bbbfdfb6d05a411e030c2c6667ebc01", master], "overrides": overrides, "master": master, "merged": "08f48262c04c039ddfb91f94b7b4e2b1a2e8a2c3", "prs": prs, "files": files, "hubs": hubs, "masterOnly": master_only}, open(out, "w"), indent=0, sort_keys=True)
print(f"files {len(files)} hubs {len(hubs)} hub units {sum(len(v) for v in hubs.values())} master-only {len(master_only)}")
