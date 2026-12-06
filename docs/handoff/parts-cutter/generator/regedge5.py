#!/usr/bin/env python3
"""regedge5.py <W> [--apply]: tsc class (g), every entry. regedge4 matched only the first `'X': OOS.Y` entry of a line;
a line can hold several. Adds DOMAIN_OF / X -> OOS / Y for every entry, and every sql-cases unit whose text reads
JOURNAL_KEYS -> each JOURNAL_KEYS element (a cut with the shell but not the elements types it any[], TS7034)."""
import sys, json, re, os
W = sys.argv[1]; APPLY = "--apply" in sys.argv
P = "test/helpers/postgres-engine-sql-cases.ts"; U = f"U:{P}#"
src = open(f"/var/tmp/trunk2/ms8/{P}").read().split("\n")
po = json.load(open(f"{W}/placement.json"))["pr_of"]
have = set(l.rstrip("\n") for l in open(f"{W}/overrides.tsv"))
NL = f"{W}/overrides-nl.json"; nl = json.load(open(NL)); haven = {(r[1], r[2]) for r in nl}
rows, nlrows, miss = [], [], 0
def add(a, b, why):
    global miss
    if a not in po or b not in po: miss += 1; return
    if any(c in s for s in (a, b) for c in "\n\t"):
        if (a, b) not in haven: nlrows.append(["edge", a, b, why]); haven.add((a, b))
        return
    r = f"edge\t{a}\t{b}\t{why}"
    if r not in have: rows.append(r); have.add(r)
for ln in src[208:2165]:
    for m in re.finditer(r"'?([A-Za-z_$][\w$]*)'?\s*:\s*OOS\.(\w+)", ln):
        add(f"{U}var:DOMAIN_OF / {m.group(1)}", f"{U}var:OOS / {m.group(2)}", f"tsc: DOMAIN_OF entry reads OOS.{m.group(2)}")
els = [k for k in po if k.startswith(f"{U}var:JOURNAL_KEYS / ") and not k.endswith("#shell")]
users = [k for k in po if k.startswith(U) and "JOURNAL_KEYS" in k[len(U):] and not k.startswith(f"{U}var:JOURNAL_KEYS")]
for u in users:
    for e in els: add(u, e, "tsc TS7034: unit reads JOURNAL_KEYS; its elements must be in the cut")
print("new tsv edges", len(rows), "new nl edges", len(nlrows), "missing ids", miss, "journal users", len(users), "elements", len(els))
if APPLY:
    open(f"{W}/overrides.tsv", "a").write("".join(r + "\n" for r in rows)); json.dump(nl + nlrows, open(NL, "w")); print("applied")
