#!/usr/bin/env python3
"""Write notes.json (the prose sections of the manifest) from the current data. Usage: mknotes.py <workdir> <round-dir>"""
import json, sys, collections, os, re
W, RD = sys.argv[1:3]
g = json.load(open(f"{W}/graph.json")); pl = json.load(open(f"{W}/placement.json")); pr_of = pl["pr_of"]; prs = pl["prs"]
N = {n["id"]: n for n in g["nodes"]}
hubs = sorted(g["hubs"]); un = collections.defaultdict(collections.Counter)
for k, nid in g["unitNode"]: un[k.split("\u0000")[0]][pr_of[nid]] += 1
prdeps = {l.split("\t")[0]: l.rstrip("\n").split("\t") for l in open(f"{W}/prdeps.tsv")}
sims = {k: {l.split("\t")[0]: (l.split("\t")[1], l.rstrip("\n").split("\t")[2]) for l in open(f"{W}/sim2-{k}.tsv")} for k in ("best", "mid", "worst")}
import subprocess
def _rev(d): return subprocess.check_output(["git", "-C", f"{W}/{d}", "rev-parse", "HEAD"], text=True).strip()
MASTER, MAIN = _rev("M"), _rev("G")
MAIN_PUSHED = os.environ.get("MAIN_PUSHED") == "1"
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
    t = l.split()
    if t: summ[t[0]] = {"_cutfail": True} if t[1:2] == ["CUTFAIL"] else dict([x.split("=", 1) for x in t[1:] if "=" in x] + [("_id", t[0])])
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
    f"master: {MASTER}. rust-engine/main: {MAIN}" + ("." if MAIN_PUSHED else " (sync 8 head; the final regeneration reruns on the pushed head)."),
    f"The plan names rust-engine/main {MAIN[:10]} (sync 8, master {MASTER[:10]}). The pushed head is now c75cce9076 (sync 9, which merges master af096d47f4). Every cut, gap and proof figure here is for {MAIN[:10]}; none is re-measured on c75cce9076. The final regeneration reruns on the pushed head.",
    f"rust-engine/main {MAIN[:10]} already merges master {MASTER[:10]}, so the gap is its tree against master. "
    f"Gap = `git diff -M {MASTER[:10]} {MAIN[:10]}` minus the trunk-only files: {sum(status.values())} paths ({status.get('A', 0)} added, {status.get('M', 0)} changed, {status.get('D', 0)} deleted). A1 (non-test source lines added under src/ and rust/, hub units included) = {sum(a1[p] for p in prs)}.",
    "Supersedes manifest cf469ac1f8. The coordinator's ruling (cuts-runtime A): each `B:<member>` bundle carries its full implementation, Rust `mod`/`use` edges are in the graph, and section 11 proves every cut at runtime, not by typecheck only.",
    "Unit of placement: a whole file, or one unit of a hub file. A hub file is cut by unit: top-level statements, class/interface/type members, object and array entries, and the cases (test/describe calls) of a test file. Every BrainEngine member (its interface entry, both engine classes' methods, its member tables) moves as one bundle `B:<member>`.",
    "Edges (a needs b): imports (named, namespace, dynamic, re-exports, `import()` types); member use (a `.member` access or a member name in a type or a test string) -> the bundle that declares that member, for members whose declaration is new or changed; napi calls -> the Rust export; same-file and same-class (`this.x`) references inside hub files; master callers a gap change breaks (compat edges); and every edge that typecheck on a cut named and the static graph missed (`overrides.tsv`, each with the cut and the error that named it).",
    "Placement: each import cycle (strongly connected group) lands whole. A source group lands at the earliest PR among its users (or as early as its own needs allow if no gap file uses it). A test lands with the latest PR whose members it needs, and never later than a source change that breaks its master version. Each label then splits at 4,900 A1 in need order (5.1a, 5.1b, ...); a cycle is never split. Under the 15K cap, adjacent cuts of one part then merge, in chain order, into one PR that ends at an existing cut (section 0); no unit moves.",
    "Proof: for every PR in chain order, the tree master + all PRs up to and including it, built with the cut tool, passes `tsc --noEmit`, `cargo check` of the addon crates, `gbrain init --pglite`, `gbrain init --rust` and the PR's own parity tests with the Rust arm required (section 11). Each PR still runs its full own tests and the 3-arm parity tests in CI.",
    "Every PR: its own tests from this list, parity tests on 3 arms in CI, `bun run verify`, `bun run typecheck`, byte-identical output, no new shadow features, about 15K source lines (A1; test and fixture lines do not count; owner go-ahead 6:36 PM PST Sat Dec 5, see section 0, Merged PRs). A PR that adds an addon test file adds its lane to rust-engine.yml and its weight to scripts/rust-engine-pool-weights.tsv in the same commit.",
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
    "Model (sim2.py, reads prdeps.tsv and c1path.json): day 0 is Sat Dec 5 (PST). At most 8 PRs are open and not landed at once; PRs open in manifest order as room frees up. A PR lands no earlier than N landing slots after it opens, and never in the same slot as a PR it depends on. 11064 may land from day 0; PR-A, PR-B and PR-8 are ready one day before the part PRs open. MF-1 and MF-2 open outside the cap; 9.1 and 9.2 wait for both. C1-proof depends on every part PR: the section 11 census shows its Rust arm passes only on the full chain, not on 5.1i. Landing slots are spread from 8:00 to 22:00 PST, weekends count.",
    "- Best: part PRs open Mon Dec 7, 6 landings a day, 1 slot of review, MF-1 and MF-2 ready Wed Dec 9.",
    "- Middle: part PRs open Tue Dec 8, 6 landings a day, 2 slots of review, MF-1 and MF-2 ready Thu Dec 10.",
    "- Worst: part PRs open Thu Dec 10, 4 landings a day, 3 slots of review, MF-1 and MF-2 ready Sat Dec 12.", "",
    "| last PR of | best | middle | worst |", "|---|---|---|---|"]
for part in ("PR-8", "5", "6", "7", "MF-1", "MF-2", "8", "9", "C1-proof"):
    S8.append(f"| {part} | {last('best', part)} | {last('mid', part)} | {last('worst', part)} |")
S8 += ["", f"Chain depth {max(int(v[1]) for v in prdeps.values()) + 1} levels; {len(prs)} PRs in this table (part PRs {len(part_prs)}), plus 11064, MF-1, MF-2 and PS. Largest part PR: {bigtxt} at {a1[big]} A1.", "",
    "### Fresh-init path (the config.ts -> env-trust.ts closure)", "",
    f"The fresh-init path is every PR that holds a file the fresh-init trace named (16 caller files, the 7 members it reads, the 16 members of the second trace (ruling off15-fwd), shared-skills setup and migration, env-trust.ts) plus all their depends-on PRs. Its static closure is {clo['closure_nodes']} nodes, {clo['closure_a1']} A1. This manifest pins that whole closure into part 5.1 (rows `pin ... fresh-init closure` in overrides.tsv), so the path is {c1['count']} PRs: {' '.join(c1['path'])}. C1-proof can land right after {c1['path'][-1]}.",
    ]
_pid = [p for p in prs if p in summ and "proof" in summ[p]]
_pass = [p for p in _pid if summ[p]["proof"].startswith("0(")]
S8 += ["Runtime check of the path: the C1 proof test (test/rust-fresh-init-e2e.serial.test.ts, Rust arm with the addon required) ran on the cuts " + ", ".join(_pid) + ". " + (f"The first cut where it passes: {_pass[0]}." if _pass else "It passed on none of them; section 11 names the failure.") if _pid else "Runtime check of the path: the C1 proof test did not run in this round.", ""]
S10 = notes["sec10"] = ["## 10. Cross-check with the part 6 member-edge list", "",
    "Source: origin vorflux/part6-member-edges d465dc76cb, docs/handoff/member-edges-part6.tsv (232 rows: 137 source moves, 66 test moves, 29 test-no-pr). It is a cross-check, not the authority; the runtime proof on the cuts (section 11) is.", ""]
tally = collections.Counter(r[5] for r in cc)
S10 += [f"Result: agree {tally['agree']}, differ {tally['differ']}, split {tally['split']}, absent {tally.get('absent', 0)}. Agree = the file lands in (or, for a source file, before) the PR the list names. Split = a hub or split test file, cut by unit across the PRs shown. Differ: each row and its reason below. A source file that lands earlier than the list needs is an agree; a differ source file lands later than the list's `needs` PR because the list read the member from a test, and the member's declaration on master is unchanged (no typecheck edge) or a later PR is the first gap user.", "",
    "| kind | file | per-file manifest | part 6 needs | new PR | reason |", "|---|---|---|---|---|---|"]
for r in cc:
    if r[5] in ("differ", "split"):
        S10.append(f"| {r[0]} | {r[1]} | {r[2]} | {r[3]} | {r[4]} | {r[6].replace('|', '/')[:220]} |")
S10.append("")
S11 = notes["sec11"] = ["## 11. Runtime proof of every cut", "",
    f"Run: `cutter/proofrun.sh` (three lanes; round directory {os.path.basename(RD)}). Per id in chain order: `bun docs/handoff/parts-cutter/cut.ts <id> --out <dir>`, then in that dir:",
    "- tsc: `node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit` (count of `error TS`).",
    "- check: `cargo check -p gbrain-store -p gbrain-napi --all-targets` in rust/ (exit code; `cached` = the same rust/ tree already passed).",
    "- build: `cargo build --release -p gbrain-napi` (the addon the next columns load; `cached` as above).",
    "- init-pglite, init-rust: `gbrain init --pglite|--rust --no-embedding --non-interactive --json` in a new empty home. Cell = exit code / memory check passed (1 = yes); `tdz` counts \"before initialization\" errors.",
    "- parity: the PR's own test/engine-parity/*.test.ts files with the Rust arm on and the addon required (exit code, pass/fail counts); `none` = the PR changes no parity file.",
    "- proof: the C1 proof test, on the last cuts of the fresh-init path and on C1-proof (exit code, pass/fail counts). It must pass on the last path cut and on C1-proof; on the cuts before them it only shows where the Rust arm starts to pass.", "",
    "| id | tsc | check | build | init-pglite | init-rust | parity | proof | green |", "|---|---:|---|---|---|---|---|---|---|"]
ok = 0
def _green(t):
    if "_cutfail" in t: return False
    if t.get("tsc") != "0": return False
    if t.get("check") not in ("0", "cached") or t.get("build") not in ("0", "cached"): return False
    for e in ("init-pglite", "init-rust"):
        v = t.get(e, "")
        if not v.startswith("0/1") or int((re.search(r"tdz(\d+)", v) or [0, "0"])[1]): return False
    v = t.get("parity")
    if v and v != "none" and not v.startswith("0("): return False
    # the proof test must pass on the last cut of the fresh-init path and on C1-proof; earlier path cuts only report it
    v = t.get("proof")
    if v and t.get("_id") in (c1["path"][-1], "C1-proof") and not v.startswith("0("): return False
    return True
for p in prs:
    t = summ.get(p)
    if not t: S11.append(f"| {p} | not run | | | | | | | no |"); continue
    if "_cutfail" in t: S11.append(f"| {p} | cut failed | | | | | | | no |"); continue
    gr = _green(t); ok += gr
    S11.append(f"| {p} | {t.get('tsc','-')} | {t.get('check','-')} | {t.get('build','-')} | {t.get('init-pglite','-')} | {t.get('init-rust','-')} | {t.get('parity','-')} | {t.get('proof','-')} | {'yes' if gr else 'no'} |")
S11 += ["", f"Green: {ok} of {len(prs)}.", ""]
with open(f"{W}/proof.tsv", "w") as fh:
    for p in prs:
        t = summ.get(p)
        fh.write(f"{p}\t{'not run' if not t else ('cut failed' if '_cutfail' in t else ('pass' if _green(t) else 'fail'))}\n")
notes["proof_pass"] = [ok, len(prs)]
S12 = notes["sec12"] = ["## 12. The cut tool", "",
    "Every part session cuts its PRs with this tool; do not build your own cutter. Files: docs/handoff/parts-cutter/cut.ts (the tool), units.ts (the hub unit cutter it imports), cut-plan.json (this manifest's placement: file -> PR, hub unit -> PR).", "",
    "```",
    "# from a gbrain checkout that has master and rust-engine/main fetched, with node_modules (typescript) installed",
    "bun docs/handoff/parts-cutter/cut.ts 5.1a --list            # the paths 5.1a changes against the PR before it (ids in chain order: section 2)",
    "bun docs/handoff/parts-cutter/cut.ts 5.1a --out ../cut-5.1a  # a detached worktree at master with the 5.1a tree written into it",
    "cd ../cut-5.1a && bun run typecheck                          # the first check of section 11 (then cargo check, init on both engines, its parity tests)",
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
    "- C1-proof: test/rust-fresh-init-e2e.serial.test.ts stays its own PR (as in the earlier manifests), owned by the fresh-init session.",
    "- PS (projection status through a typed member) and MF-1, MF-2: as in the earlier manifests (new work, not in the gap).",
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
    "Each edge below is in the graph (column 'edge'), lands in the PR shown, and the PR order holds it (the user PR is the same as or after the PR it needs, by the chain). The runtime proof in section 11 is the check.", "",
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
