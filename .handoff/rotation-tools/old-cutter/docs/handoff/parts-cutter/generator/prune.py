#!/usr/bin/env python3
"""Drop compat override edges F:<module> -> <test node> when the test file names nothing that module exports
(an attribution candidate, not the cause). Usage: prune.py <overrides.tsv> -> writes pruned file in place, prints counts."""
import re, sys, os, collections
P = sys.argv[1]
def text(p):
    out = ""
    for root in ("M", "G"):
        try: out += open(f"{root}/{p}").read()
        except Exception: pass
    return out
EXP = re.compile(r"export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum|abstract\s+class)\s+([\w$]+)")
EXPL = re.compile(r"export\s*(?:type\s*)?\{([^}]*)\}")
exp_cache = {}
def exports(p):
    if p in exp_cache: return exp_cache[p]
    t = text(p); s = set(EXP.findall(t))
    for m in EXPL.findall(t):
        for part in m.split(","):
            part = part.strip().split(" as ")[-1].strip()
            if part: s.add(part.replace("type ", ""))
    exp_cache[p] = s; return s
words_cache = {}
def words(p):
    if p not in words_cache: words_cache[p] = set(re.findall(r"[\w$]+", text(p)))
    return words_cache[p]
keep, drop = [], collections.Counter()
for l in open(P):
    t = l.rstrip("\n").split("\t")
    if t[0] == "edge" and len(t) > 3 and t[3].startswith("compat") and t[1].startswith("F:") and t[2].startswith(("F:test/", "U:test/")):
        mod = t[1][2:]; tf = t[2][2:].split("#")[0]
        if mod.endswith((".ts", ".tsx")) and exports(mod) and not (exports(mod) & words(tf)):
            drop[mod] += 1; continue
    keep.append(l)
open(P, "w").writelines(keep)
print("dropped", sum(drop.values()), drop.most_common(12))
