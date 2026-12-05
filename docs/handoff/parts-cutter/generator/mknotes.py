#!/usr/bin/env python3
"""Write notes.json (the prose sections of the manifest) from the current data. Usage: mknotes.py <workdir> <round-dir>"""
import json, sys, collections, os, re
W, RD = sys.argv[1:3]
g = json.load(open(f"{W}/graph.json")); pl = json.load(open(f"{W}/placement.json")); pr_of = pl["pr_of"]; prs = pl["prs"]
N = {n["id"]: n for n in g["nodes"]}
hubs = sorted(g["hubs"]); un = collections.defaultdict(collections.Counter)
for k, nid in g["unitNode"]: un[k.split("\u0000")[0]][pr_of[nid]] += 1
prdeps = {l.split("\t")[0]: l.rstrip("\n").split("\t") for l in open(f"{W}/prdeps.tsv")}
sims = {k: {l.split("\t")[0]: (l.split("\t")[1], l.rstrip("\n").split("\t")[2]) for l in open(f"{W}/sim-{k}.tsv")} for k in ("best", "mid", "worst", "fast8")}
c1 = json.load(open(f"{W}/c1path.json")); clo = json.load(open(f"{W}/c1closure.json"))
nop = json.load(open(f"{W}/nopin/c1path.json")) if os.path.exists(f"{W}/nopin/c1path.json") else None
nsims = {k: {l.split("\t")[0]: (l.split("\t")[1], l.rstrip("\n").split("\t")[2]) for l in open(f"{W}/nopin/sim-{k}.tsv")} for k in ("best", "mid", "worst")} if nop else None
cc = [l.rstrip("\n").split("\t") for l in open(f"{W}/crosscheck.tsv")][1:]
status = collections.Counter(l.split("\t")[0] for l in open(f"{W}/gap-status.tsv") if l.strip())
a1 = collections.Counter(); 
for i, n in N.items(): a1[pr_of[i]] += n["a1"]
part_prs = [p for p in prs if p[0].isdigit()]
big = max(part_prs, key=lambda p: a1[p])
bigtxt = " and ".join(q for q in part_prs if a1[q] == a1[big]) + (" (tied)" if sum(a1[q] == a1[big] for q in part_prs) > 1 else "")
summ = {}
for l in open(f"{RD}/summary.txt"):
    t = l.split(); summ[t[0]] = t
import datetime as dt
def d(k, p, S=None):
    S = S or sims
    v = S[k].get(p)
    if not v: return "-"
    day = dt.date.fromisoformat(v[0]); return f"{day.strftime('%a %b')} {day.day} {int(v[1]):02d}:00 PST"
def last(k, part, S=None):
    S = S or sims
    xs = [(S[k][p][0], int(S[k][p][1]), p) for p in S[k] if (p.split(".")[0] == part if part[0].isdigit() else p == part)]
    m = max(xs); return d(k, m[2], S)
notes = {}
R = notes["refs"] = [
    "master: 3547379d0670ff71df8775c9c3dfab4e572453ad. rust-engine/main: 6c3983265bbbfdfb6d05a411e030c2c6667ebc01.",
    "Gap tree: 08f48262c04c039ddfb91f94b7b4e2b1a2e8a2c3 = `git merge-tree --write-tree 6c3983265b 3547379d06` (a clean merge). It equals the tree of sync 7's head 5e789287d62c5bfdacd4acda368f11c59a6c72e6 except 7 trunk-only files (rust-engine.yml lanes, pool weights, scripts/trunk/*, the census test), which stay on rust-engine/main. "
    f"Gap = `git diff -M 3547379d06 08f48262c0`: {sum(status.values())} paths ({status.get('A', 0)} added, {status.get('M', 0)} changed, {status.get('D', 0)} deleted). A1 (non-test source lines added under src/ and rust/, hub units included) = {sum(a1[p] for p in prs)}.",
    "Supersedes manifest 5ab084ec85 (the per-file cut, which had no member edges). The coordinator's ruling A1: one regeneration with member edges, proof by typecheck on real cuts.",
    "Unit of placement: a whole file, or one unit of a hub file. A hub file is cut by unit: top-level statements, class/interface/type members, object and array entries, and the cases (test/describe calls) of a test file. Every BrainEngine member (its interface entry, both engine classes' methods, its member tables) moves as one bundle `B:<member>`.",
    "Edges (a needs b): imports (named, namespace, dynamic, re-exports, `import()` types); member use (a `.member` access or a member name in a type or a test string) -> the bundle that declares that member, for members whose declaration is new or changed; napi calls -> the Rust export; same-file and same-class (`this.x`) references inside hub files; master callers a gap change breaks (compat edges); and every edge that typecheck on a cut named and the static graph missed (`overrides.tsv`, each with the cut and the error that named it).",
    "Placement: each import cycle (strongly connected group) lands whole. A source group lands at the earliest PR among its users (or as early as its own needs allow if no gap file uses it). A test lands with the latest PR whose members it needs, and never later than a source change that breaks its master version. Each label then splits at 4,900 A1 in need order (5.1a, 5.1b, ...); a cycle is never split.",
    "Proof: for every PR in chain order, the tree master + all PRs up to and including it, built with the cut tool, passes `tsc --noEmit` (section 11). A typecheck pass is not a test pass: each PR still runs its own tests and the 3-arm parity tests in CI.",
    "Every PR: its own tests from this list, parity tests on 3 arms in CI, `bun run verify`, `bun run typecheck`, byte-identical output, no new shadow features, about 5K source lines. A PR that adds an addon test file adds its lane to rust-engine.yml and its weight to scripts/rust-engine-pool-weights.tsv in the same commit.",
    "Cutting ahead: cut each PR on top of the branch of the PR before it in chain order (`cut <id>` gives that whole tree). A stacked PR gets rust-engine.yml on `pull_request`; test.yml runs only into master. When a dependency lands (squash), merge master into the next branch (plain merge, no force-push), rerun the cheap tier, then it is ready for its slot.",
]
S7 = notes["sec7"] = ["## 7. Hub files, split test files and trunk-only files", "",
    f"{len(hubs)} files are cut by unit, not by file. The cut tool writes, for each PR, the master text plus the units of that PR and every PR before it. Columns: file, PRs that add units (units per PR).", "", "```"]
for h in hubs:
    c = un[h]
    if not c: continue
    S7.append(f"{h}\t" + ", ".join(f"{p} ({c[p]})" for p in sorted(c, key=prs.index)))
S7 += ["```", "",
    "Split test files: each test file above that lists more than one PR is split by case; each case lands with the latest PR whose members it needs. `test/helpers/config-reader-registry.ts` is a hub file split by unit (entry).",
    "Hub files that are not TypeScript (rust-engine.yml, docs/TESTING.md, llms-full.txt, package.json, scripts/rust-engine-pool-weights.tsv, scripts/serial-files.tsv, scripts/structural-suites.tsv): each PR adds only its own lines (its lanes, weights, scripts and .serial rows) and regenerates the generated files (`bun run build:llms`, the structural-suites and flag-registry generators). The cut tool keeps master's copy of these; the PR adds its lines by hand.",
    "Trunk-only (stay on rust-engine/main, in no master PR): scripts/trunk/* and test/scripts/trunk-addon-job-census.test.ts.", ""]
S8 = notes["sec8"] = ["## 8. Landing model, dates and the fresh-init path", "",
    "Model (sim.py, reads prdeps.tsv): landing slots at fixed hours each day, weekends count. A PR lands only after each direct depends-on PR landed at least N slots earlier (merge master + cheap tier + full CI). Part PRs are ready from Sun Dec 6; MF-1 and MF-2 code ready Wed Dec 9; 9.1 and 9.2 wait for MF-1 and MF-2. C1-proof lands after every PR of the fresh-init path. The model assumes enough open stacked PRs to feed every slot.", "",
    "- Best: 5 landings a day, a dependent 2 slots after its dependency, no extra rounds.",
    "- Middle: 4 a day, 2 slots, every PR 1 day late.",
    "- Worst: 3 a day, 3 slots, every PR 2 days late (one review round plus one CI or flake round).",
    "- Fast: 8 a day, 2 slots (only if reviews and CI keep up).", "",
    "| last PR of | best | middle | worst | fast |", "|---|---|---|---|---|"]
for part in ("PR-8", "5", "6", "7", "8", "9", "C1-proof"):
    S8.append(f"| {part} | {last('best', part)} | {last('mid', part)} | {last('worst', part)} | {last('fast8', part)} |")
S8 += ["", f"Chain depth {max(int(v[1]) for v in prdeps.values()) + 1} levels; {len(prs)} PRs in this table (part PRs {len(part_prs)}), plus 11064, MF-1, MF-2 and PS. Largest part PR: {bigtxt} at {a1[big]} A1.", "",
    "### Fresh-init path (the config.ts -> env-trust.ts closure)", "",
    f"The fresh-init path is every PR that holds a file the fresh-init trace named (16 caller files, the 7 members it reads, shared-skills setup and migration, env-trust.ts) plus all their depends-on PRs. Its static closure is {clo['closure_nodes']} nodes, {clo['closure_a1']} A1. This manifest pins that whole closure into part 5.1 (rows `pin ... fresh-init closure` in overrides.tsv), so the path is {c1['count']} PRs: {' '.join(c1['path'])}. C1-proof can land right after 5.1j.",
    ]
if nop:
    import datetime as _dt
    _npl = json.load(open(f"{W}/nopin/placement.json")); _pl = json.load(open(f"{W}/placement.json"))
    _a1n = {n["id"]: n["a1"] for n in json.load(open(f"{W}/graph.json"))["nodes"]}
    _is51 = lambda q: q.startswith("5.1") and len(q) == 4 and q[3].isalpha()
    _sum51 = lambda pl: sum(_a1n.get(k, 0) for k, q in pl["pr_of"].items() if _is51(q))
    pin_cost = int(round((_sum51(_pl) - _sum51(_npl)) / 100.0) * 100)
    _extra = sorted(set(q for q in _pl["prs"] if _is51(q)) - set(q for q in _npl["prs"] if _is51(q)))
    pin_prs = ("more PRs: " if len(_extra) > 1 else "one more PR, ") + ", ".join(_extra) if _extra else "no extra PR"
    def _t(path, pr):
        for l in open(path):
            t = l.rstrip("\n").split("\t")
            if t[0] == pr: return _dt.datetime.strptime(t[1], "%Y-%m-%d") + _dt.timedelta(hours=int(t[2]))
    _sh = []
    for k, nm in (("best", "best"), ("mid", "middle"), ("worst", "worst")):
        h = (_t(f"{W}/sim-{k}.tsv", "9.4") - _t(f"{W}/nopin/sim-{k}.tsv", "9.4")).total_seconds() / 3600
        _sh.append(f"{nm} {'+' if h >= 0 else '-'}{abs(h):g} h")
    p9shift = "by " + ", ".join(_sh) + " against no pins"
    S8 += [f"Without the pins the same closure spreads over {len(nop['path'])} PRs (it reaches 9.4: config.ts, mcp-usage.ts and the migrations live there), and C1-proof lands best {d('best', 'C1-proof', nsims)}, middle {d('mid', 'C1-proof', nsims)}, worst {d('worst', 'C1-proof', nsims)}. With the pins: best {d('best', 'C1-proof')}, middle {d('mid', 'C1-proof')}, worst {d('worst', 'C1-proof')}. Cost: part 5.1 carries about {pin_cost:,} more A1 ({pin_prs}); part 9's end moves {p9shift}."]
S8 += ["Caveat: the path is the static closure plus the trace's runtime members. Only the proof test on a real 5.1j cut with the addon proves it; if it fails, the missing member's PR is the next pin.", ""]
S10 = notes["sec10"] = ["## 10. Cross-check with the part 6 member-edge list", "",
    "Source: origin vorflux/part6-member-edges d465dc76cb, docs/handoff/member-edges-part6.tsv (232 rows: 137 source moves, 66 test moves, 29 test-no-pr). It is a cross-check, not the authority; typecheck on the cuts is.", ""]
tally = collections.Counter(r[5] for r in cc)
S10 += [f"Result: agree {tally['agree']}, differ {tally['differ']}, split {tally['split']}, absent {tally.get('absent', 0)}. Agree = the file lands in (or, for a source file, before) the PR the list names. Split = a hub or split test file, cut by unit across the PRs shown. Differ: each row and its reason below. A source file that lands earlier than the list needs is an agree; a differ source file lands later than the list's `needs` PR because the list read the member from a test, and the member's declaration on master is unchanged (no typecheck edge) or a later PR is the first gap user.", "",
    "| kind | file | 5ab084ec85 | part 6 needs | new PR | reason |", "|---|---|---|---|---|---|"]
for r in cc:
    if r[5] in ("differ", "split"):
        S10.append(f"| {r[0]} | {r[1]} | {r[2]} | {r[3]} | {r[4]} | {r[6].replace('|', '/')[:220]} |")
S10.append("")
S11 = notes["sec11"] = ["## 11. Typecheck proof", "",
    f"Run: `cutter/round.sh` over every id in chain order (two lanes). Each line: `bun docs/handoff/parts-cutter/cut.ts <id> --out <dir>`, then `node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit` in that dir. Round directory: {os.path.basename(RD)}.", "",
    "| id | tsc exit | errors | seconds |", "|---|---:|---:|---:|"]
ok = 0
for p in prs:
    t = summ.get(p)
    if not t: S11.append(f"| {p} | not run | - | - |"); continue
    if t[1] == "CUTFAIL": S11.append(f"| {p} | cut failed | - | - |"); continue
    rc = t[1].split("=")[1]; er = t[2].split("=")[1]; sec = t[3].split("=")[1]
    ok += rc == "0" and er == "0"
    S11.append(f"| {p} | {rc} | {er} | {sec} |")
S11 += ["", f"Pass: {ok} of {len(prs)}.", ""]
with open(f"{W}/proof.tsv", "w") as fh:
    for p in prs:
        t = summ.get(p)
        res = "not run" if not t else ("cut failed" if t[1] == "CUTFAIL" else ("pass" if t[1] == "rc=0" and t[2] == "errors=0" else f"fail ({t[2].split('=')[1]} errors)"))
        fh.write(f"{p}\t{res}\n")
notes["proof_pass"] = [ok, len(prs)]
S12 = notes["sec12"] = ["## 12. The cut tool", "",
    "Every part session cuts its PRs with this tool; do not build your own cutter. Files: docs/handoff/parts-cutter/cut.ts (the tool), units.ts (the hub unit cutter it imports), cut-plan.json (this manifest's placement: file -> PR, hub unit -> PR).", "",
    "```",
    "# from a gbrain checkout that has master and rust-engine/main fetched, with node_modules (typescript) installed",
    "bun docs/handoff/parts-cutter/cut.ts 5.1a --list            # the paths 5.1a changes against the PR before it (ids in chain order: section 2)",
    "bun docs/handoff/parts-cutter/cut.ts 5.1a --out ../cut-5.1a  # a detached worktree at master with the 5.1a tree written into it",
    "cd ../cut-5.1a && bun run typecheck                          # the proof run of section 11",
    "git switch -c vorflux/part5-5.1a && git add -A && git commit  # the session commits; the tool never commits or pushes",
    "```", "",
    "What `cut <id>` does: checks that master and rust-engine/main are the commits in section 1 and that their merge gives the gap tree; writes every gap file of PRs up to and including <id> (added, changed, deleted, renamed); for a hub file writes master's text plus the units of those PRs (imports trimmed to the names used); leaves every other file at master. `--plan <file>` uses another cut-plan.json. The plan pins the trees: when master moves, merge master into the branch after the cut (the tool cuts from the pinned master).", ""]
S13 = notes["sec13"] = ["## 13. Named choices", "",
    "- atom-backlog: src/core/engine-sql/atom-backlog.ts lands in 6.8 (its first gap user, the doctor extract-atoms check). PR-8 stays a small level-0 master PR (58 A1); 6.8 depends on PR-8 through the chain (5.1h needs PR-8). This is the simpler choice in the coordinator's p6-edges-list message.",
    "- src/core/rust-engine.ts: a hub file cut by unit. Its top-level imports (RUST_ENGINE_MEMBERS, STORE_MEMBERS, OWNER_FORWARDED_OPERATIONS from owner-ipc/whole-op.ts, RECEIPT_STOP_OWNERS, rustStoreGuard) follow the units that use them: an imported module lands no later than the first PR that adds a unit using it, and the cut tool trims the import list to the names the kept units use. PRs that add its units: " + ", ".join(sorted(un["src/core/rust-engine.ts"], key=prs.index)) + ".",
    "- Changed master signatures: an edge goes from any hub unit that uses a changed type or function to the module that defines it (for example getConfigValues -> lockConfigValues in engine-sql/config.ts; SourceSyncStampOptions in engine-sql/sources.ts). Typecheck on each cut checks it.",
    "- Members served inside a PR: a store-member file (for example store-members/schema-detect.ts, serving pageTypeTotals, countLivePagesAtPathPrefix and probeUntypedPathPrefix) lands in the same PR as, or a later PR than, the bundle that declares each member it serves.",
    "- Test helpers (test files that are not *.test.ts, such as test/engine-parity/harness.ts units and rust-refusals.ts) land as early as their own needs allow, so a test is never held late by a helper.",
    "- Tests the part 6 list moved to a later PR for a runtime member (a parity case that calls a member through the Rust arm): pinned to that PR (rows `pin ... part 6 list` in overrides.tsv).",
    "- Test files typecheck showed cannot be cut by case (a case uses a helper the other cases share): test/schema-error-write-paths.test.ts and test/doctor.test.ts. The first is a whole file; test/doctor.test.ts is a hub (PR-8 adds its doctor-search case).",
    "- Compat edges (a gap change breaks a master caller) come from typecheck on the cuts. An attribution candidate that the broken file never names is dropped (cutter/prune.py), so one error does not glue unrelated files into one PR.",
    "- C1-proof: test/rust-fresh-init-e2e.serial.test.ts stays its own PR (as in 5ab084ec85), owned by the fresh-init session.",
    "- PS (projection status through a typed member) and MF-1, MF-2: as in 5ab084ec85 (new work, not in the gap).",
    "- Part 5 grows: 5.1 is " + str(sum(1 for p in prs if p.startswith('5.1') and len(p) == 4 and p[3].isalpha())) + " PRs (5.1a to 5.1" + max(p[3] for p in prs if p.startswith('5.1') and len(p) == 4 and p[3].isalpha()) + "), a sequential chain: each needs the one before it. New ids are letters; the other ids keep their numbers.", ""]
json.dump(notes, open(f"{W}/notes.json", "w"), indent=1)
print("notes ok; proof", ok, "of", len(prs))
# --- extra rows, totals, and the named pilot edges (pilot-edges-A)
n_part = len(part_prs)
notes["extra_rows"] = [
    "| 11064 | Page-twin parity test: same-millisecond write tie (test only; open, waiting for its slot) | 0 | - | 3 | 0 | 0 | 56 | not cut here | " + " / ".join(d(k, "11064") for k in ("best", "mid", "worst")) + " |",
    "| MF-1 | Rust vector search keeps memory bounded on a long run of equal distances | 0 | - (cut on master) | 1-2 | 0 | new work | new | not cut here | " + " / ".join(d(k, "MF-1") for k in ("best", "mid", "worst")) + " |",
    "| MF-2 | Rust page-body purge stops reading every manifest row once per purge chunk | 0 | - (cut on master) | 2-3 | 0 | new work | new | not cut here | " + " / ".join(d(k, "MF-2") for k in ("best", "mid", "worst")) + " |",
    "| PS | Projection status read through a typed member, so Rust no longer refuses it silently | after 8.1 | 8.1 | small | 0 | under 100 | new | not cut here | after 8.1 |",
    "",
    f"Totals: {n_part} part PRs (ids 5.x to 9.x, 5.1 split into 5.1a to 5.1{max(p[3] for p in prs if p.startswith('5.1') and len(p) == 4 and p[3].isalpha())}) + PR-A + PR-B + PR-8 + C1-proof = {len(prs)} rows cut by the tool; + 11064, MF-1, MF-2 and PS (not in the gap) = {len(prs) + 4} PRs. A1 in part PRs: {sum(a1[p] for p in part_prs)}. Largest PR: {bigtxt}, {a1[big]} A1 each.",
]
def rowpr(i): return pr_of.get(i, "?")
px = {p: i for i, p in enumerate(prs)}
reach = {}
for p in prs: reach[p] = set()
for p in prs:
    for q in [x for x in prdeps.get(p, [p, "", ""])[2].split(",") if x]: reach[p] |= {q} | reach[q]
def path(a, b): return "yes" if b in reach.get(a, set()) or a == b else "no"
PE = notes["sec14"] = ["## 14. Edges named by the port-tool pilot and the parts 8+9 session", "",
    "Each edge below is in the graph (column 'edge'), lands in the PR shown, and the PR order holds it (the user PR is the same as or after the PR it needs, by the chain). The typecheck table in section 11 is the proof.", "",
    "| # | edge | user (PR) | needs (PR) | order holds |", "|---|---|---|---|---|"]
E = [("1", "engine-members/facts-statements.ts entry listPurgeProbeItems -> engine-sql/facts-purge-plan.ts (PurgeItemsProbe)", "B:listPurgeProbeItems", "F:src/core/engine-sql/facts-purge-plan.ts"),
     ("1", "facts-statements.ts entry listPurgeVersionBodies -> engine-sql/segmented-purge-writes.ts (PurgeVersionBodyQuery, PurgeVersionBodyRow)", "B:listPurgeVersionBodies", "F:src/core/engine-sql/segmented-purge-writes.ts"),
     ("1", "facts-statements.ts projection-rebuild entries (listQueuedPageProjections and 20 more) -> engine-sql/projection-rebuild.ts", "B:listQueuedPageProjections", "F:src/core/engine-sql/projection-rebuild.ts"),
     ("2", "engine-members/ledgers.ts entries registerPurgeRedaction, releasePurgeRedactionsForField, replayPagePurges, readPurgeReplaySchema -> engine-sql/belief-purge.ts", "B:replayPagePurges", "F:src/core/engine-sql/belief-purge.ts")]
for num, txt, a, b in E:
    PE.append(f"| {num} | {txt} | {rowpr(a)} | {rowpr(b)} | {'yes' if px.get(rowpr(b), 99) <= px.get(rowpr(a), -1) else 'NO'} |")
PE += ["", "How 1 and 2 were fixed: the hub entries (members) that need those engine-sql files move with them (bundles), not whole PRs merged. facts-statements.ts and ledgers.ts are hub files cut by entry, so each entry lands with the engine-sql file it imports; the type-only import lines are trimmed to the names the kept entries use.", "",
    "Parts 8+9 cycles (PR order, from prdeps.tsv; 'path' = the first PR depends on the second through the chain):", ""]
for a_, b_ in (("8.5", "8.2"), ("8.5", "8.4"), ("8.4", "8.5"), ("8.5", "8.1"), ("8.1", "8.5"), ("8.6", "5.3")):
    if a_ in reach and b_ in reach: PE.append(f"- {a_} needs {b_}: {path(a_, b_)}.")
PE += ["", "No PR depends on a later PR (placement reports 0 order violations), so no cycle remains between PRs. Item 5 of the pilot (v0_14_0.ts and v0_28_0.ts need rust-engine/errors.ts): " + f"v0_14_0.ts in {rowpr('F:src/commands/migrations/v0_14_0.ts')}, v0_28_0.ts in {rowpr('F:src/commands/migrations/v0_28_0.ts')}, rust-engine/errors.ts in {rowpr('F:src/core/rust-engine/errors.ts')}.", ""]
json.dump(notes, open(f"{W}/notes.json", "w"), indent=1)
