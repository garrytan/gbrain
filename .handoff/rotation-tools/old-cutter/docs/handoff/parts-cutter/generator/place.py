#!/usr/bin/env python3
"""Place every graph node in a PR. Usage: place.py <workdir> [cap]. Reads graph.json (+ overrides.tsv), writes placement.json, prdeps.tsv, prs.txt."""
import json, sys, collections, os
W = sys.argv[1]; CAP = int(sys.argv[2]) if len(sys.argv) > 2 else 4900
g = json.load(open(f"{W}/graph.json"))
ORDER = g["ORDER"] + ["C1-proof"]; FIXED = {"PR-A", "PR-B", "PR-8"}; FIXED_IDX = {ORDER.index(x) for x in FIXED}
DEFAULT = ORDER.index("5.1")
N = {n["id"]: n for n in g["nodes"]}
deps = {i: {d for d, _ in n["deps"] if d in N and d != i} for i, n in N.items()}
why = {i: {d: w for d, w in n["deps"]} for i, n in N.items()}
# overrides: "edge<TAB>a<TAB>b<TAB>reason" adds a needs b; "pin<TAB>node<TAB>label<TAB>reason" sets own label
if os.path.exists(f"{W}/overrides.tsv"):
    for l in open(f"{W}/overrides.tsv"):
        if not l.strip() or l.startswith("#"): continue
        k, a, b, *r = l.rstrip("\n").split("\t")
        if k == "edge" and a in N and b in N: deps[a].add(b); why[a][b] = "override: " + (r[0] if r else "")
        if k == "pin" and a in N: N[a]["own"] = ORDER.index(b); N[a]["pinned"] = True
# overrides-nl.json: [["edge", a, b, reason], ...] for ids that hold a newline or tab (overrides.tsv cannot carry them)
if os.path.exists(f"{W}/overrides-nl.json"):
    for k, a, b, r in json.load(open(f"{W}/overrides-nl.json")):
        if k == "edge" and a in N and b in N: deps[a].add(b); why[a][b] = "override: " + r
INF = 10**9
own = {i: (n["own"] if n["own"] is not None else INF) for i, n in N.items()}
src = [i for i in N if not N[i]["isTest"]]
srcset = set(src)

def tarjan(nodes, edges):
    index, low, onst, st, comp, comps, cnt = {}, {}, set(), [], {}, [], [0]
    for root in nodes:
        if root in index: continue
        work = [(root, iter(sorted(edges[root])))]
        index[root] = low[root] = cnt[0]; cnt[0] += 1; st.append(root); onst.add(root)
        while work:
            v, it = work[-1]; nxt = next(it, None)
            if nxt is not None:
                if nxt not in index:
                    index[nxt] = low[nxt] = cnt[0]; cnt[0] += 1; st.append(nxt); onst.add(nxt); work.append((nxt, iter(sorted(edges[nxt]))))
                elif nxt in onst: low[v] = min(low[v], index[nxt])
            else:
                work.pop()
                if work: low[work[-1][0]] = min(low[work[-1][0]], low[v])
                if low[v] == index[v]:
                    c = []
                    while True:
                        w = st.pop(); onst.discard(w); comp[w] = len(comps); c.append(w)
                        if w == v: break
                    comps.append(c)
    return comp, comps

sedges = {i: {d for d in deps[i] if d in srcset} for i in src}
comp, comps = tarjan(src, sedges)
cdeps = collections.defaultdict(set); cimp = collections.defaultdict(set)
for a in src:
    for b in sedges[a]:
        if comp[a] != comp[b]: cdeps[comp[a]].add(comp[b]); cimp[comp[b]].add(comp[a])
cown = {c: min(own[x] for x in ps) for c, ps in enumerate(comps)}
fixed = {c for c, ps in enumerate(comps) if any(own[x] in FIXED_IDX and not N[x]["id"].startswith(("B:", "U:")) for x in ps)}
# Kahn, importers first
indeg = {c: len(cimp[c]) for c in range(len(comps))}
q = collections.deque(c for c in range(len(comps)) if indeg[c] == 0); topo = []
eff = dict(cown)
while q:
    c = q.popleft(); topo.append(c)
    for d in cdeps[c]:
        if d not in fixed: eff[d] = min(eff[d], eff[c])
        indeg[d] -= 1
        if indeg[d] == 0: q.append(d)
assert len(topo) == len(comps)
# floating comps: as early as their deps allow (ASAP), never later than their importers need them
isfloat = {c: all(own[x] >= INF for x in ps) for c, ps in enumerate(comps)}
ASAP = os.environ.get("FLOAT", "asap") == "asap"
for c in reversed(topo):
    if isfloat[c] and (ASAP or eff[c] >= INF):
        e = max([eff[d] for d in cdeps[c]] + [DEFAULT])
        eff[c] = min(e, eff[c]) if eff[c] < INF else e
place = {}
for c, ps in enumerate(comps):
    for x in ps: place[x] = eff[c]
# fixed comps whose deps were placed later (fixed comps do not pull FIXED deps) -> violation reported below
# tests: as late as their deps need, no later than a source change that breaks their master version
tests = [i for i in N if N[i]["isTest"]]
HELPER = lambda x: own[x] not in FIXED_IDX and N[x]["files"] and not any(f.endswith((".test.ts", ".test.tsx")) for f in N[x]["files"]) and os.environ.get("HELPERS_EARLY", "1") == "1"
tset = set(tests)
tedges = {i: {d for d in deps[i] if d in tset} for i in tests}
tcomp, tcomps = tarjan(tests, tedges)
tcd = collections.defaultdict(set)
for a in tests:
    for b in tedges[a]:
        if tcomp[a] != tcomp[b]: tcd[tcomp[a]].add(tcomp[b])
# topo deps-first over test comps
order = []; seen = set()
def dfs(c):
    stack = [(c, iter(sorted(tcd[c])))]; seen.add(c)
    while stack:
        v, it = stack[-1]; n = next(it, None)
        if n is None: stack.pop(); order.append(v)
        elif n not in seen: seen.add(n); stack.append((n, iter(sorted(tcd[n]))))
for c in range(len(tcomps)):
    if c not in seen: dfs(c)
upper = collections.defaultdict(lambda: INF)  # test node -> latest allowed (a source change needs it)
for s in src:
    for d in deps[s]:
        if d in tset: upper[d] = min(upper[d], place[s])
conflicts = []
for c in order:
    ps = tcomps[c]
    lo = max([place[d] for x in ps for d in deps[x] if d in place] + [-1])
    hi = min(upper[x] for x in ps)
    # test helpers (test files that are not *.test.ts) keep no topic label: they land as early as their needs allow
    o = min((own[x] for x in ps if not HELPER(x)), default=INF)
    p = max(lo, o if o < INF else lo, DEFAULT if lo < 0 and o >= INF else -1)
    if p > hi:
        if lo <= hi: p = hi
        else: conflicts.append((ps, lo, hi))
    for x in ps: place[x] = p
# groups, deps-first emission, cap split
pos_topo = {}
for k, c in enumerate(reversed(topo)):  # deps first
    for x in comps[c]: pos_topo[x] = k
base = len(topo)
for k, c in enumerate(order):
    for x in tcomps[c]: pos_topo[x] = base + k
groups = collections.defaultdict(list)
for x in N: groups[place[x]].append(x)
pr_of = {}; prs = []
def band_chunks(xs):
    """Split one label into PRs that can land in parallel: band = how much of the label lies under a group (A1 on its
    longest need chain, in steps of BAND lines); groups of one band that do not touch each other are packed into PRs
    of at most CAP. A band piece bigger than CAP is cut in need order (a short chain)."""
    B = int(os.environ.get("BAND", CAP))
    cid = lambda x: ("s", comp[x]) if x in comp else ("t", tcomp[x])
    order_c = []; members = collections.defaultdict(list); w = collections.Counter()
    for x in xs:
        c = cid(x)
        if c not in members: order_c.append(c)
        members[c].append(x); w[c] += N[x]["a1"]
    seen = set(); cd = collections.defaultdict(set)
    for c in order_c:
        for x in members[c]:
            for d in deps[x]:
                if d in place and place[d] == place[x] and cid(d) != c and cid(d) in seen: cd[c].add(cid(d))
        seen.add(c)
    start = {}; band = {}
    for c in order_c:
        start[c] = max([start[d] + w[d] for d in cd[c]] + [0])
        band[c] = max([int(start[c] // B)] + [band[d] for d in cd[c]])
    out = []
    for b in sorted(set(band.values())):
        cs = [c for c in order_c if band[c] == b]; cset = set(cs)
        par = {c: c for c in cs}
        def f(c):
            while par[c] != c: par[c] = par[par[c]]; c = par[c]
            return c
        for c in cs:
            for d in cd[c]:
                if d in cset: par[f(c)] = f(d)
        pieces = collections.defaultdict(list)
        for c in cs: pieces[f(c)].append(c)
        bins = []  # [size, [comps]]
        for pc in sorted(pieces.values(), key=lambda pc: -sum(w[c] for c in pc)):
            sz = sum(w[c] for c in pc)
            if sz > CAP:  # cut in need order
                cur = [0, []]
                for c in pc:
                    if cur[1] and cur[0] + w[c] > CAP: bins.append(cur); cur = [0, []]
                    cur[0] += w[c]; cur[1].append(c)
                bins.append(cur); continue
            for bn in bins:
                if bn[0] + sz <= CAP and not bn[2:]: bn[0] += sz; bn[1].extend(pc); break
            else: bins.append([sz, list(pc)])
        for bn in bins:
            out.append([x for c in sorted(bn[1], key=order_c.index) for x in members[c]])
    return out
for li in sorted(groups):
    lab = ORDER[li]
    xs = sorted(groups[li], key=lambda x: (pos_topo[x], x))
    # one need order over sources AND tests of this label (a source that breaks a test needs it), so a split never
    # puts a node before something it needs; groups (cycles over both) stay whole
    if os.environ.get("JOINT", "1") == "1":
        xset = set(xs); je = {x: {d for d in deps[x] if d in xset} for x in xs}
        jc, jcs = tarjan(xs, je)   # tarjan emits groups deps-first
        jpos = {x: k for k, c in enumerate(jcs) for x in c}
        xs = sorted(xs, key=lambda x: (jpos[x], pos_topo[x], x))
        LCOMP = {x: ("j", jc[x]) for x in xs}
    else:
        LCOMP = {x: (("s", comp[x]) if x in comp else ("t", tcomp[x])) for x in xs}
    # keep SCC members together: chunk by comp
    if os.environ.get("SPLIT", "seq") == "band" and lab not in FIXED and sum(N[x]["a1"] for x in xs) > CAP:
        chunks = band_chunks(xs)
        for k, ch in enumerate(chunks):
            name = lab + "abcdefghijklmnopqrstuvwxyz"[k]
            prs.append(name)
            for x in ch: pr_of[x] = name
        continue
    chunks = [[]]; size = 0; last_comp = None
    ctot = collections.Counter()
    for x in xs: ctot[LCOMP[x]] += N[x]["a1"]
    for x in xs:
        a = N[x]["a1"]; cid = LCOMP[x]
        # split before a whole strongly connected group that would push the chunk over the cap
        if lab not in FIXED and chunks[-1] and cid != last_comp and size + ctot[cid] > CAP:
            chunks.append([]); size = 0
        chunks[-1].append(x); size += a; last_comp = cid
    for k, ch in enumerate(chunks):
        name = lab if len(chunks) == 1 else lab + "abcdefghijklmnop"[k]
        prs.append(name)
        for x in ch: pr_of[x] = name
pidx = {p: i for i, p in enumerate(prs)}
# a test that a source change breaks lands in that source's chunk; its own needs move with it when they float in the same label
changed = True; rounds = 0
while changed and rounds < 20:
    changed = False; rounds += 1
    for t in tests:
        bound = [pr_of[s] for s in src if t in deps[s]]
        if not bound: continue
        b = min(bound, key=lambda x: pidx[x])
        if pidx[pr_of[t]] > pidx[b]:
            pr_of[t] = b; changed = True
    for x in N:
        for d in deps[x]:
            if pidx[pr_of[d]] > pidx[pr_of[x]] and place[d] == place[x] and not N[d].get("pinned"):
                pr_of[d] = pr_of[x]; changed = True
prdeps = collections.defaultdict(set); bad = []
for a in N:
    for b in deps[a]:
        if pr_of[a] != pr_of[b]:
            if pidx[pr_of[b]] > pidx[pr_of[a]]: bad.append((a, pr_of[a], b, pr_of[b], why[a].get(b, "")))
            else: prdeps[pr_of[a]].add(pr_of[b])
def reach(p, memo={}):
    if p in memo: return memo[p]
    s = set()
    for d in prdeps[p]: s |= {d} | reach(d)
    memo[p] = s; return s
direct = {p: sorted({d for d in prdeps[p] if not any(d in reach(o) for o in prdeps[p] if o != d)}, key=lambda x: pidx[x]) for p in prs}
level = {}
for p in prs: level[p] = 1 + max((level[d] for d in prdeps[p]), default=-1)
size = collections.Counter(); tsize = collections.Counter(); cnt = collections.Counter(); files = collections.defaultdict(set)
for x in N: size[pr_of[x]] += N[x]["a1"]; tsize[pr_of[x]] += N[x]["test"]; cnt[pr_of[x]] += 1; files[pr_of[x]] |= set(N[x]["files"])
with open(f"{W}/prdeps.tsv", "w") as f:
    for p in prs: f.write(f"{p}\t{level[p]}\t{','.join(direct[p])}\t-\n")
big = [c for c in comps if len(c) > 1] + [c for c in tcomps if len(c) > 1]
with open(f"{W}/prs.txt", "w") as f:
    f.write(f"prs={len(prs)} depth={max(level.values()) + 1} cycles={len(big)} largest_cycle={max(map(len, big), default=0)} bad={len(bad)} test_conflicts={len(conflicts)}\n")
    for p in prs: f.write(f"{p}\tlevel={level[p]}\tnodes={cnt[p]}\tfiles={len(files[p])}\tA1={size[p]}\ttest={tsize[p]}\tdeps={','.join(direct[p])}\n")
json.dump({"prs": prs, "pr_of": pr_of}, open(f"{W}/placement.json", "w"))
with open(f"{W}/violations.tsv", "w") as f:
    for r in bad: f.write("\t".join(map(str, r)) + "\n")
with open(f"{W}/test-conflicts.tsv", "w") as f:
    for ps, lo, hi in conflicts: f.write(f"{','.join(ps)}\t{ORDER[lo] if lo >= 0 else '-'}\t{ORDER[hi] if hi < INF else '-'}\n")
with open(f"{W}/cycles.tsv", "w") as f:
    for c in sorted(big, key=len, reverse=True): f.write(f"{len(c)}\t{chr(31).join(sorted(c))}\n")
print(open(f"{W}/prs.txt").read())
