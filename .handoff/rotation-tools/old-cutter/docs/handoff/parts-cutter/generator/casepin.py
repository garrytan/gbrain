#!/usr/bin/env python3
"""casepin.py <base placement.json> <raw placement.json> <out>: tf18 (Ember's ruling A). After a test file becomes a hub
(cut by case), keep every unit that existed in the base placement at its base cut, take only the new case units from
the raw re-place, and drop the whole-file ids that the split replaced. Use it when a re-place re-packs sub-cuts."""
import json, sys
a = json.load(open(sys.argv[1])); b = json.load(open(sys.argv[2]))
pa, pb = a["pr_of"], b["pr_of"]
assert a["prs"] == b["prs"], "PR list changed"
out = {k: v for k, v in pa.items() if k in pb}
out.update({k: v for k, v in pb.items() if k not in pa})
json.dump({"prs": b["prs"], "pr_of": out}, open(sys.argv[3], "w"))
print("kept", sum(1 for k in pa if k in pb), "new", sum(1 for k in pb if k not in pa), "dropped", [k for k in pa if k not in pb])
