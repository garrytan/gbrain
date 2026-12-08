#!/usr/bin/env python3
"""regedge4.py <W> [--apply]: tsc class (g). Each DOMAIN_OF entry `'X': OOS.Y` reads the OOS / Y property, so
`U:...sql-cases.ts#var:DOMAIN_OF / X` needs `U:...sql-cases.ts#var:OOS / Y` (edge a b = a depends on b)."""
import sys, json, re
W = sys.argv[1]; APPLY = "--apply" in sys.argv
P = "test/helpers/postgres-engine-sql-cases.ts"
src = open(f"/var/tmp/trunk2/ms8/{P}").read().split("\n")
po = json.load(open(f"{W}/placement.json"))["pr_of"]
have = set(l.rstrip("\n") for l in open(f"{W}/overrides.tsv"))
rows = []; miss = 0
for ln in src[208:2165]:
    m = re.match(r"\s*'?([A-Za-z_$][\w$]*)'?\s*:\s*OOS\.(\w+)", ln)
    if not m: continue
    a = f"U:{P}#var:DOMAIN_OF / {m.group(1)}"; b = f"U:{P}#var:OOS / {m.group(2)}"
    if a not in po or b not in po: miss += 1; continue
    r = f"edge\t{a}\t{b}\ttsc: DOMAIN_OF entry reads OOS.{m.group(2)}"
    if r not in have: rows.append(r)
print("new edges", len(rows), "missing ids", miss)
if APPLY:
    open(f"{W}/overrides.tsv", "a").write("".join(r + "\n" for r in rows)); print("applied")
