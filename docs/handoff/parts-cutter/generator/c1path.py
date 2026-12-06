#!/usr/bin/env python3
"""Fresh-init path on the regenerated manifest, and the config.ts -> env-trust.ts closure cases.
Usage: c1path.py <workdir>. Path = every PR that holds a file the fresh-init trace named (16 caller files, 7 member files,
the proof test's own needs), plus all their depends-on PRs (transitively), plus MF-1/MF-2 when 9.1 or 9.2 is in it."""
import json, sys, collections, subprocess, os
W = sys.argv[1]
g = json.load(open(f"{W}/graph.json")); pl = json.load(open(f"{W}/placement.json")); pr_of = pl["pr_of"]; prs = pl["prs"]
N = {n["id"]: n for n in g["nodes"]}
deps = {i: {d for d, _ in n["deps"]} for i, n in N.items()}
for l in open(f"{W}/overrides.tsv"):
    t = l.rstrip("\n").split("\t")
    if t[0] == "edge" and t[1] in N and t[2] in N: deps[t[1]].add(t[2])
prdeps = {l.split("\t")[0]: [d for d in l.rstrip("\n").split("\t")[2].split(",") if d] for l in open(f"{W}/prdeps.tsv")}
def anc(ps):
    out = set(); st = list(ps)
    while st:
        p = st.pop()
        if p in out: continue
        out.add(p); st.extend(prdeps.get(p, []))
    if out & {"9.1", "9.2"}: out |= {"MF-1", "MF-2"}
    return out
CALLERS = ["src/core/access/serves.ts", "src/core/last-retrieved.ts", "src/core/mcp-usage.ts", "src/core/db-lock.ts", "src/core/op-checkpoint.ts",
           "src/commands/migrations/v0_14_0.ts", "src/core/quarantine.ts", "src/core/reason-trailers.ts", "src/core/behavior-change-notice.ts",
           "src/core/config.ts", "src/commands/migrations/v0_28_0.ts", "src/core/cycle/extract-takes.ts", "src/core/backup/coverage.ts",
           "src/core/ops/persistence.ts", "src/cli/main.ts", "src/mcp/server.ts"]
MEMBERS = {"isFactPurged": "trust-withdrawals.ts", "isFactWithdrawn": "trust-withdrawals.ts", "listFactWithdrawalDates": "trust-withdrawals.ts",
           "readSourcePurgeFlags": "trust-withdrawals.ts", "listPageTrustTiersByKey": "trust-tier-reads.ts", "pageAwaitsRederive": "trust-tier-reads.ts",
           "publicationJournalStore": "publication-journal.ts",
           # the off-15 trace (trunk lead ruling off15-fwd): members a fresh `gbrain init --rust` reaches, with their wrapper files
           "countArchivedEmbeddingWork": "embed-stale-work.ts", "countWaitingJobs": "jobs-health.ts", "findPagesByTitles": "alias-fanout-reads.ts",
           "readSourceWriteRow": "memory-mutation-reads.ts", "listFactQuotedPageMatches": "facts-trust.ts", "ageOutSessionState": "session-state.ts",
           "capSessionStatePerClient": "session-state.ts", "readPageProvenanceComplete": "embeddings.ts", "readPageStampTimes": "mention-pass.ts",
           "claimNotifierLease": "notifier.ts", "releaseNotifierLease": "notifier.ts", "recordNotifierSyncerHost": "notifier.ts",
           "pruneSatisfiedWantedMarkers": "notifier.ts", "listNotifierHostSourceRows": "notifier.ts", "readSyncDispatchRow": "cli-reads-import.ts",
           "readFreshContentDatabase": "content-setup.ts"}
INIT = ["src/core/shared-skills/setup.ts", "src/core/shared-skills/migration.ts", "src/core/shared-skills/migration-host-work.ts", "src/core/env-trust.ts"]
# files a fresh `gbrain init --rust` reaches on the 5.2 cut (p4 trace, rounds/p4/initfix.log)
INIT += [l.strip() for l in open(f"{sys.argv[1]}/init-extra.txt") if l.strip()] if os.path.exists(f"{sys.argv[1]}/init-extra.txt") else []
PROOF = "test/rust-fresh-init-e2e.serial.test.ts"
def where(f): return pr_of.get("F:" + f) or ("hub" if f in g["hubs"] else "master")
seed = set()
rows = []
for f in CALLERS + INIT:
    p = where(f); rows.append(("caller" if f in CALLERS else "init", f, p))
    if p not in ("hub", "master"): seed.add(p)
for m, f in MEMBERS.items():
    p = pr_of.get("B:" + m, "master"); rows.append(("member", m, p))
    if p != "master": seed.add(p)
    for cand in ("src/core/rust-engine/store-members/" + f, "src/core/engine-sql/" + f):
        q = pr_of.get("F:" + cand)
        if q: rows.append(("member file", cand, q)); seed.add(q)
# the proof test's own needs
pt = "F:" + PROOF
need = {pr_of[d] for d in deps.get(pt, set()) if d in pr_of}
seed |= need
path = anc(seed)
order = [p for p in prs if p in path] + [p for p in ("MF-1", "MF-2") if p in path]
res = {"path": order, "count": len(order), "rows": rows, "proof_test_pr": pr_of.get(pt), "proof_needs": sorted(need, key=lambda p: prs.index(p))}
json.dump(res, open(f"{W}/c1path.json", "w"), indent=1)
print("path", len(order), " ".join(order))
print("not on path:", " ".join(p for p in prs if p not in path))
for r in rows: print("  ", *r)
print("proof test placed in", res["proof_test_pr"], "needs", res["proof_needs"])
# node-level closure: every graph node the fresh-init seeds need, transitively (what a targeted early chain would carry)
seeds = {"F:" + f for f in CALLERS + INIT if "F:" + f in N} | {"B:" + m for m in MEMBERS if "B:" + m in N}
for f in MEMBERS.values():
    for cand in ("src/core/rust-engine/store-members/" + f, "src/core/engine-sql/" + f):
        if "F:" + cand in N: seeds.add("F:" + cand)
# the proof test's own non-test needs are seeds too (its run reaches them)
seeds |= {d for d in deps.get(pt, ()) if d in N and not N[d]["isTest"]}
clo = set(); st = list(seeds)
while st:
    x = st.pop()
    if x in clo: continue
    clo.add(x); st.extend(d for d in deps.get(x, ()) if d in N and not N[d]["isTest"])
by = collections.Counter(); byn = collections.Counter()
for x in clo: by[pr_of[x]] += N[x]["a1"]; byn[pr_of[x]] += 1
tot = sum(by.values()); allsrc = sum(N[x]["a1"] for x in N if not N[x]["isTest"])
print(f"closure: {len(clo)} nodes, A1 {tot} of {allsrc} gap A1; by PR:", " ".join(f"{p}={by[p]}" for p in prs if by[p]))
LAST51 = max((p for p in prs if p.startswith("5.1") and p[3:].isalpha()), key=prs.index)
late = [p for p in prs if by[p] and prs.index(p) > prs.index(LAST51)]
print("closure A1 after 5.1:", sum(by[p] for p in late), "in", len(late), "PRs")
json.dump(sorted(x for x in clo if prs.index(pr_of[x]) > prs.index(LAST51)), open(f"{W}/c1late.json", "w"), indent=0)
json.dump({"closure_nodes": len(clo), "closure_a1": tot, "by_pr": {p: by[p] for p in prs if by[p]}}, open(f"{W}/c1closure.json", "w"), indent=1)
