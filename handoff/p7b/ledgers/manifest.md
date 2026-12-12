# Rust engine landing: parts 5 to 9 manifest

This file is the split for the parallel part sessions. It is generated, with member edges, from the trees named below. Do not hand-edit the lists: regenerate. Cut every PR with the tool in section 12 (`cut <id>`); do not build your own cutter.

## 0. Merged PRs under the 15K cap

Owner go-ahead 6:36 PM PST Sat Dec 5, relayed by the coordinator: a new Rust PR carries up to about 15K source lines (A1; test and fixture lines do not count). Adjacent cuts of one part merge, in chain order, into one PR. Each merged PR ends at an existing cut, so its tree is `cut <last id>`. No unit moves, no boundary moves, no merge across parts. PR-A, PR-B, PR-8, 11064, PS and C1-proof stay standalone (the vector search tie fix and the page purge memory fix have landed on master); C1-proof stays last. Sections 2, 6 and 11 still list the cuts; this section is the PR list.

12 PRs (3 standalone, 8 part PRs, C1-proof). Longest chain 8: 5.1a-5.1c, 5.1d-5.1f, 5.1g-5.3, 5.4-5.10, 6.1-6.8, 7.1-7.6, 8.1-8.7, 9.1-9.4 (C1-proof after it). 11064 and PS are outside this list and stay standalone. The vector search tie fix (https://github.com/garrytan/gbrain/pull/11087) and the page purge memory fix (https://github.com/garrytan/gbrain/pull/11109) have landed on master. 5.1 has no cut 5.1j, so 5.2 and 5.3 join 5.1g-5.1i (14,552 A1); 5.2-5.10 in one PR would be 16,352 A1, over the cap.

| merged PR | member cuts (tree = `cut <end>`) | depends on | A1 source | test lines | diff | sliced review | UNCALLED +/-/total | end cut: tsc / cargo check / init --pglite / init --rust / parity | goldens regenerated | lands (size-scaled) best / middle / worst / worst+1 |
|---|---|---|---:|---:|---:|---|---|---|---|---|
| PR-A | PR-A | - | 0 | 12 | 0.0 MB, 2 files | no | +0 / -0 / 0 | 0 / cached / 0/1/tdz0 / 2/0/tdz0 / none | none | Mon Dec 07 10:00 PST / Tue Dec 08 13:00 PST / Thu Dec 10 18:00 PST / Fri Dec 11 8:00 PST |
| PR-B | PR-B | - | 90 | 28 | 0.0 MB, 3 files | no | +0 / -0 / 0 | 0 / cached / 0/1/tdz0 / 2/0/tdz0 / none | none | Mon Dec 07 13:00 PST / Tue Dec 08 15:00 PST / Fri Dec 11 8:00 PST / Fri Dec 11 12:00 PST |
| PR-8 | PR-8 | - | 58 | 3 | 0.0 MB, 4 files | no | +0 / -0 / 0 | 0 / cached / 0/1/tdz0 / 2/0/tdz0 / none | none | Mon Dec 07 15:00 PST / Tue Dec 08 17:00 PST / Fri Dec 11 12:00 PST / Fri Dec 11 15:00 PST |
| 5.1a-5.1c | 5.1a 5.1b 5.1c | - | 14443 | 347 | 1.8 MB, 207 files | no | +177 / -0 / 177 | 0 / cached / 0/1/tdz0 / 2/0/tdz0 / none (all member cuts: none) | exports/error-codes.json, exports/runtime.json, exports/types.json, sql-text/_classification.json, sql-text/_driver.json, sql-text/facts.json, sql-text/sources.json | Thu Dec 10 8:00 PST / Fri Dec 11 10:00 PST / Mon Dec 14 15:00 PST / Mon Dec 14 18:00 PST |
| 5.1d-5.1f | 5.1d 5.1e 5.1f | 5.1a-5.1c | 14318 | 758 | 1.8 MB, 207 files | no | +122 / -31 / 268 | 0 / cached / 0/1/tdz0 / 2/0/tdz0 / none (all member cuts: none) | exports/runtime.json, exports/types.json, sql-text/_classification.json, sql-text/_driver.json, sql-text/pages.json, sql-text/sources.json, sql-text/timeline.json | Thu Dec 10 10:00 PST / Fri Dec 11 13:00 PST / Mon Dec 14 18:00 PST / Tue Dec 15 8:00 PST |
| 5.1g-5.3 | 5.1g 5.1h 5.1i 5.2 5.3 | PR-B,5.1d-5.1f | 14324 | 26002 | 5.1 MB, 631 files | yes | +203 / -27 / 444 | 0 / cached / 0/1/tdz0 / 0/1/tdz0 / 0(121pass/0fail) (all member cuts: 1(270pass/2fail)) | exports/runtime.json, exports/types.json, sql-text/_classification.json, sql-text/_driver.json, sql-text/chunks.json, sql-text/facts.json, sql-text/links.json, sql-text/pages.json, sql-text/salience.json, sql-text/sources.json | Thu Dec 10 13:00 PST / Fri Dec 11 15:00 PST / Tue Dec 15 8:00 PST / Tue Dec 15 12:00 PST |
| 5.4-5.10 | 5.4 5.5 5.6 5.7 5.8 5.9 5.10 | 5.1d-5.1f,5.1g-5.3 | 14021 | 12231 | 3.8 MB, 541 files | yes | +192 / -80 / 556 | 0 / cached / 0/1/tdz0 / 0/1/tdz0 / 0(55pass/0fail) (all member cuts: 0(307pass/0fail)) | exports/runtime.json, exports/types.json, sql-text/_classification.json, sql-text/_driver.json, sql-text/chunks.json, sql-text/code-edges.json, sql-text/links.json, sql-text/pages.json, sql-text/sources.json, sql-text/tags.json | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST / Tue Dec 15 15:00 PST |
| 6.1-6.8 | 6.1 6.2 6.3 6.4 6.5 6.6 6.7 6.8 | PR-8,5.4-5.10 | 13218 | 28772 | 5.7 MB, 825 files | yes | +192 / -200 / 548 | 0 / cached / 0/1/tdz0 / 0/1/tdz0 / 0(76pass/0fail) (all member cuts: 0(487pass/0fail)) | exports/runtime.json, exports/types.json, sql-text/_classification.json, sql-text/_driver.json, sql-text/links.json, sql-text/pages.json, sql-text/salience.json, sql-text/sources.json | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST / Tue Dec 15 18:00 PST |
| 7.1-7.6 | 7.1 7.2 7.3 7.4 7.5 7.6 | 6.1-6.8 | 4883 | 20946 | 3.2 MB, 419 files | yes | +102 / -241 / 409 | 0 / cached / 0/1/tdz0 / 0/1/tdz0 / 0(3pass/0fail) (all member cuts: 0(574pass/0fail)) | exports/runtime.json, exports/types.json, sql-text/_classification.json, sql-text/_driver.json, sql-text/sources.json; added at 7.2: sql-text/fact-cache-watermark.json, sql-text/trust-generation.json | Thu Dec 10 20:00 PST / Sat Dec 12 8:00 PST / Tue Dec 15 18:00 PST / Wed Dec 16 8:00 PST |
| 8.1-8.7 | 8.1 8.2 8.3 8.4 8.5 8.6 8.7 | 6.1-6.8,7.1-7.6 | 5602 | 71546 | 8.3 MB, 856 files | yes | +6 / -335 / 80 | 0 / cached / 0/1/tdz0 / 0/1/tdz0 / 0(444pass/0fail) (all member cuts: 0(1813pass/0fail)) | exports/runtime.json, exports/types.json, sql-text/_classification.json, sql-text/_driver.json, sql-text/chunks.json, sql-text/files.json, sql-text/sources.json, sql-text/takes.json | Fri Dec 11 8:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 8:00 PST / Wed Dec 16 12:00 PST |
| 9.1-9.4 | 9.1 9.2 9.3 9.4 | 6.1-6.8,8.1-8.7 | 7050 | 34157 | 6.6 MB, 511 files | yes | +0 / -80 / 0 | 0 / cached / 0/1/tdz0 / 0/1/tdz0 / 0(345pass/0fail) (all member cuts: 0(631pass/0fail)) | none | Fri Dec 11 10:00 PST / Sat Dec 12 13:00 PST / Wed Dec 16 12:00 PST / Wed Dec 16 15:00 PST |
| C1-proof | C1-proof | - | 0 | 554 | 0.0 MB, 1 files | no | +0 / -0 / 0 | 0 / cached / 0/1/tdz0 / 0/1/tdz0 / none | none | Fri Dec 11 13:00 PST / Sat Dec 12 15:00 PST / Wed Dec 16 15:00 PST / Wed Dec 16 18:00 PST |

Round p16 (plan published with this manifest; the moves are listed under round p16 below): the A1 source column is measured on plan p16 (plan p16.2 for 5.1a-5.1c to 6.1-6.8: bounded-reads.ts override lines). The raw and UNCALLED columns are round p15 figures. The test lines, diff, end-cut proof, goldens and dates columns are still the round p13 figures; they were not re-measured on p14, p15 or p16. summary.txt in this round is carried from p15, which carried it from p13. The p16 proof is listed below.

End cut columns: rc of tsc / cargo check (cached = passed earlier on the same rust/ tree hash) / init --pglite (rc/x/tdz) / init --rust (rc 2 before 5.1i is accepted by ruling A) / the end cut's own parity tests; "all member cuts" runs the parity tests of every member cut on the end-cut tree, PGLite and Rust arms, addon required (cutter/pargroup.sh).

Test-case moves (the coordinator's ruling A, COORD-parts-merged-ABC:2012-PST; plan tf18): three test files are now cut by case (hubs), and 7 cases land one merged PR later. No source unit and no merged-PR boundary moved; every other unit keeps its tf17 cut.

- test/engine-parity/fact-purge-commit.test.ts, "purge_fact --status --continue writes through the derivation sweep": 7.3 -> 8.7 (8.1-8.7).
- test/engine-parity/hot-memory-meta.test.ts, the suppress and allow cases: 8.2 -> 9.4 (9.1-9.4).
- test/engine-parity/refusal-swallow-sites.test.ts lane 14, the 4 migrate-embeddings --status --json cases (and their `status` helper): 8.2 -> 9.4 (9.1-9.4).
- Re-proof on the tf18 plan: 7.1-7.6 all member cuts 574/0, 8.1-8.7 1813/0, 9.1-9.4 631/0 (PGLite and Rust arms, addon required). End cuts 7.6, 8.7, 9.4 and cuts 7.3, 8.2: tsc 0, init --pglite 0, init --rust 0, goldens 0.
- Still open, not a cut gap: 5.1g-5.3 coverage.test.ts "every parity file runs every arm": chunk-reads.test.ts has no row in test/postgres-unit-arms.txt. That file is a non-TypeScript hub; each PR adds its own rows by hand (section 7).
- Not yet in this table: `bun run verify` on each end cut, and per-PR guard rows (the coordinator's ruling, COORD-cutter-verify:2045-PST). They come with the C(a) cutter work.
- The test lines column is the tf17 count; the 7 moved cases change it only for 7.1-7.6, 8.1-8.7 and 9.1-9.4.

UNCALLED (shrink-only, per merged PR), measured on each round p15 end-cut tree by the test's own scan (parts-cutter/generator/uncalled.ts `unreferenced`). Running total after each PR, added / removed / total: 5.1a-5.1c +177/-0/177; 5.1d-5.1f +122/-31/268; 5.1g-5.3 +203/-27/444; 5.4-5.10 +192/-80/556; 6.1-6.8 +192/-200/548; 7.1-7.6 +102/-241/409; 8.1-8.7 +6/-335/80; 9.1-9.4 +0/-80/0 (round p14 totals: 74, 224, 447, 550, 548, 409, 80, 0). E1 moves the purge-redaction closure into 5.1a, so 5.1a-5.1c declares 103 more members before their first caller. 994 distinct names are UNCALLED on some p15 end cut. 958 of them already have a smoke in parts-cutter/uncalled-smokes/ (961 smokes). 36 names have no smoke yet: 34 first uncalled at 5.1c and 2 at 5.1f. They are listed in parts-cutter/proof/uncalled-missing-p15.tsv. OPEN: the UNCALLED drop must add these 36 smokes, regenerate uncalled-rows.tsv and the per-cut lists, and re-run smoke-check on the p15 end cuts. Until then, uncalled-rows.tsv, proof/uncalled/ and the smoke-check numbers that follow are round p14's. Smoke rules (unchanged): every row has a smoke (the coordinator's ruling A, COORD-smokes-A:2235-PST: part 5 first, then part 6 at 379043be4f, then the trunk lead's smokes). 5.1a-5.1c.ts is part 5's 69, byte for byte; each other file holds the smokes of the members its PR first leaves uncalled (`.p6.ts` from part 6, `.t.ts` from the trunk lead). Round p14 smoke-check (the smoke block in order and in reverse, then tsc on the coverage file): 5.1c fwd 0 (81 pass) / rev 0 / tsc 0; 5.1f 231 / 0 / 0; 5.3 454 / 0 / 0; 5.10 557 / 0 / 0; 6.8 555 / 0 / 0; 7.6 416 / 0 / 0; 8.7 87 / 0 / 0.

Sliced review (diff over 2 MB): 5.1g-5.3, 5.4-5.10, 6.1-6.8, 7.1-7.6, 8.1-8.7, 9.1-9.4. Each gets one receipt per area plus a final check on the combined head.

Human review: every part PR touches access, grants, OAuth, the secret store, private pages, the storage format, transactions or privacy. Areas by file: 5.1a-5.1c access credentials, members, policy, grants model, page and private visibility, journal.rs, store codec, persistence schema; 5.1d-5.1f access control, grants, tokens, OAuth clients, revocation and grants, credential reseal hold, persistence journal, snapshot overlay; 5.1g-5.3 serve-http access, access actor, token binding, OAuth provider, credential reseal, effect journal, migrations, page visibility; 5.4-5.10 access rules and team, secret store, secret spans, owner credentials, private-label and visibility scans, storage manifest, page body schema; 6.1-6.8 access handover and reach, legacy token grants, transcript secrets, secret-store restore, intent redaction, topology transaction, schema health; 7.1-7.6 repair access, facts purge transaction and journal, redacted facts, secret spans, purge schema; 8.1-8.7 open twins, embedding migration, redact finish; 9.1-9.4 enforced member, access serves, peer credentials, storage-manifest adopt, export snapshot. PR-A, PR-B, PR-8 and C1-proof touch none.

Dates (cutter/sim3.py on the merged prdeps; 8 open PRs at most; arguments open day, merges per day, review slots, the day of the two memory fixes; both have since landed). Size-scaled review adds one slot per 1,250 A1 above the first 1,250.

| case | part 9 end | C1-proof |
|---|---|---|
| flat best | Wed Dec 9 17:00 PST | Wed Dec 9 20:00 PST |
| flat middle | Thu Dec 10 20:00 PST | Fri Dec 11 08:00 PST |
| flat worst | Mon Dec 14 08:00 PST | Mon Dec 14 12:00 PST |
| size-scaled best | Fri Dec 11 10:00 PST | Fri Dec 11 13:00 PST |
| size-scaled middle | Sat Dec 12 13:00 PST | Sat Dec 12 15:00 PST |
| size-scaled worst | Wed Dec 16 12:00 PST | Wed Dec 16 15:00 PST |
| size-scaled worst, one more round per PR | Wed Dec 16 15:00 PST | Wed Dec 16 18:00 PST |
| worst, 3 merges per day, one more day per PR | Sat Dec 19 13:00 PST | Sat Dec 19 17:00 PST |

Placement moves (the coordinator's ruling A, COORD-cutter-p5-A:2116-PST; round p12). These move files only; no unit and no merged-PR boundary moves:

- test/held-embedding-approval.test.ts: deleted in 5.1i (was 5.1a), where its `.serial` replacement lands. A1 change 0 (test file).
- scripts/build-pglite-fresh-schema.ts: the fresh-schema activation-revision hunk lands in 5.1a (was 9.4). A1: 5.1a-5.1c +3 (14525 -> 14528), 9.1-9.4 -3 (7129 -> 7126).
- test/openclaw-skill-plugin.test.ts: deleted in 9.3 (was 5.1i), where its `.serial` replacements land (part 6 gap 4). A1 change 0 (test file).
- Guard rows (engine-sql-dynamic entries, orphan held rows, ratchet baseline rows, module-size ceilings) are per-PR rows written by `parts-cutter/generator/guards.ts`; each wiring PR removes its own held rows, and the step fails if a row outlives its wiring PR. On 5.1a-5.1c the cutter output equals part 5's guard commit 314a3c8ae9 byte for byte (`parts-cutter/proof/p5-guards-5.1a-5.1c.md`).

Gap 1 triage (finished 10:05 PM PST Sat Dec 5; table `parts-cutter/proof/gap1-triage.tsv`). Cut 6.8 has 18 failing files and cut 5.1c has 2. None is a flake; each has a proved fix. Fixed now (tooling, no plan change): cut.ts decoded every blob as UTF-8, which corrupted the one binary fixture (format-7.gbrain-backup, 5.1i, 66597 -> 73829 bytes); the cutter now writes non-UTF-8 blobs byte for byte, checked against b8820dcf10. cut.ts also runs a blob check after every cut: each file it copies whole must hash to its source blob (merged head, master or override); rebuilt hub files are only counted. On round p12 every end cut passes (5.1c 2169 of 2169 files, 5.1i 2383, 5.1f 2211, 5.3 2440, 5.10 2640, 6.8 2880, 7.6 3067, 8.7 3512, 9.4 3756, C1-proof 3757), and 5.1i's format-7.gbrain-backup is blob fa026573ae, the same as rust-engine/main and part 6's restore 0f575bef0c. It is the only non-UTF-8 file among the 3,785 cut paths. Lanes re-cut their trees with this cut.ts. Round p13 (the moves listed as pending in manifest dc256a08a0; COORD-p13-A:2220-PST, the coordinator's ruling) is applied. Round p14 adds three variant plans and two test-only moves. No merged-PR boundary moves. Log: the cutter's rounds/p14/merge-log.tsv and extra-moves.tsv.

- Part 7 (COORD-cutter-p7-22:2225-PST, the coordinator's ruling): all 22 cut-caused failures in 7.1-7.6 are ordering problems; none is a code bug. Ruling C as written (move the confirming entries later) leaves 8 writes with no confirming entry. This plan moves the confirming reads earlier instead (20 reads, 316 A1; decision pending with the coordinator). The 8 writes and their reads: moveFactWithdrawalSubject (5.1b) needs isFactWithdrawn 5.1h -> 5.1b; clearOntologySlots, deleteRekeyLosers and repointSupersededToKept (5.1b) need listActiveFactsForEntity 5.1f -> 5.1b; clearTieHeldGenerationRows (5.1a) needs listHeldGenerationRows 7.4 -> 5.1a; expireFactAtDate and expireFactSuperseded (5.1a) need readFactActivity 7.2 -> 5.1a; insertRetrievalEvents (5.1c) needs readRetrievalEvent 5.1d -> 5.1c. Also src/core/statement-deadline.ts and test/doctor-typed-reads-deadline.test.ts 9.4 -> 7.2. Tests that land later: fact-purge-path-members, page-purge-path-members and page-purge-rust-refusal 7.3 -> 8.6; purge-plan-sql-pin 7.3 -> 8.5; rust-receipt-compaction-refusal 7.5 -> 8.6. In all 214 unit moves, 13 file moves and 6 new hub files (src/core/engine-sql/facts-cycle.ts, take-proposals.ts, store-members/takes.ts, generation-repair.ts, src/core/rust-engine/owner-ipc/routes.ts and confirming-reads.ts).
- Part 5 branch-wide fixes (COORD-p5-branchwide:2145-PST and COORD-cutter-p5-bw:2255-PST): the savepoint scope and restoreWriteTrust units 5.1h -> 5.1a; src/core/facts/owner-relink.ts 7.2 -> 5.1b; 6 rust-engine.ts units and src/commands/engine-shadow-replay.ts 9.1 -> 5.1a. 8 unit moves, 2 file moves. One of part 5's six fixes (the union fix) cannot be made from the merged head's text and stays an addition on top of the cut, as do part 5's child.ts:246 change (without it rust-engine-private-reads is 51/20 on 5.1a-5.1c; with it 71/0).
- Part 6 sweep (COORD-cutter-p6-sweep:2305-PST): test/single-consumer-second-process.serial.test.ts 6.7 -> 8.6 (it needs the takes capability); src/core/rust-engine/owner-ipc/whole-op.ts becomes a hub (69 units) and forwardWholeOperation moves 5.4 -> 8.6.
- Found by the p14 re-proof, test-only (A1 0): in the hub test/helpers/postgres-engine-sql-cases.ts, the OOS entry factsCycle 5.1f -> 5.1b (5.1b tsc TS2339: the moved DOMAIN_OF.listActiveFactsForEntity row names it) and the OOS entry takeProposals 5.1i -> 5.1f (DOMAIN_OF.readOpCheckpointDoc moved to 5.1f).
- Schema v353 and v354 stay at 5.1a (decision pending with the coordinator).
- Re-proof on plan p14 (targeted, not the full section 11 run): all 44 cuts cut with every copied file matching its source blob; tsc 0 on every cut; rust-owner-ipc-confirming-reads passes on every cut; backup-rust-roundtrip 25/0 at PR-A, 5.4, 5.10, 6.8, 7.6, 8.5 and 8.6; doctor-typed-reads-stall 30/0 at 7.1 and 35/0 at 7.2-7.6; at 8.6 single-consumer-second-process 2/0, fact-purge-path-members 18/0, page-purge-path-members 12/0, page-purge-rust-refusal 3/0, purge-plan-sql-pin 4/0 (also 4/0 at 8.5), rust-receipt-compaction-refusal 2/0 with GBRAIN_TEST_RUST_ARM=1 (without it the suite skips; run.sh and section 11 must set it); facts-relink 27/0 and bw6-savepoint-scope 1/0 at 5.1b; abort-cleanup-writes 2/0 at 5.1a-5.1c. The 5 moved part 7 test files are absent at 7.2-7.6, as planned. engine-surface-coverage is 10/1 on every cut before 9.4 (the cut trees carry no smokes yet; the UNCALLED drop adds them) and 11/0 at 9.4.
- Closed in round p15 (plan p15c member-table moves): on all 43 cuts 5.1a-9.4, rust-engine-member-access passes 4/0 and rust-owner-ipc-confirming-reads passes; engine-surface-coverage fails only its UNCALLED case (10/1) before 9.4 and passes 11/0 at 9.4; rust-owner-ipc-read-classes (it lands at 9.3) passes 7/0 at 9.3 and 9.4. Round p14 had member-access failures at 5.1b and 5.1d-8.5. Run 7:03-7:19 AM PST Sun Dec 6, tests only, plus tsc 0 on 5.1a; tsc on the other cuts is in the re-proof below.

Round p16.3 (plan p16.3, cut-plan.json sha1 d014f93c42; coordinator rulings COORD-5.1c-p16-done:1705-PST and COORD-p16.3-scope:1705-PST, the coordinator's, not the owner's):

- Cause: on cut 5.1c of plan p16, 5 files fail on PGLite or Postgres because master's copy of a generated text, golden or test counts or probes what the cut already changed: docs/CLI_REFERENCE.md (error-code count), scripts/structural-suites.tsv (test-suite shape), the gauge golden acquires-by-case.json (16 new acquire lines), and two Postgres tests that expect 11 request indexes where the cut builds 12. The gauge sequence case also fails at every cut from 5.6 to 9.3 (the hold matcher waits for a tag query the cut no longer sends). `bun run regen:all --check` and `--goldens` find the same kind of drift in 22 more artifacts: the Rust engine status page, the error-code docs, the two generated registries in src, llms-full.txt, and the export and SQL-text contract goldens. The p16 null entries at 5.1d for public-surface.json, the error-code docs, the adapter digests and the export goldens were wrong: the 5.1a text, or a newer one, is the right text after 5.1d too.
- Override texts (`generator/p16_3.py`, 269 rows in `overrides.tsv`, each with its `.blob`): 32 named rows (CLI_REFERENCE.md, structural-suites.tsv and acquires-by-case.json regenerated per cut; public-surface.json at 5.1d; G's text of the two request-index tests at 5.1c, of hidden-exact-identity.test.ts at 5.1c, of the gauge golden test at 5.6, of structural-suites.tsv at 9.4 and of acquires-by-case.json at 8.3) and 237 rows in `generator/p16_3-regen.tsv`. That table is derived from `regen:all --goldens` on every cut 5.1c to C1-proof: a row where the regenerated text differs from what the cut writes, null where the cut's own text is fresh again. Per path: status.md 37 cuts, adapter-digests 37, export types 36 and runtime 35, SQL-text goldens 83 over 13 files, cli-flag-registry 4, error-code docs 3, export error codes 1, llms-full.txt 1 (G's text at 9.4).
- Placement moves (docs and fixtures only, no unit): acquires-by-case.json 5.1i -> 9.4; test/fixtures/goldens/cli/help-and-errors.json 5.1i -> 9.3 (master's text is the fresh one up to 9.2); five behavior-change notices move to the cut of the changelog.d fragment that carries their marker (engine_swap_write_count_marked 5.4 -> 9.1, read_commands_missing_store_rust 9.4 -> 5.4, derived_alias_frontmatter_row_lane6 7.5 -> 9.4, search_coverage_exact_capped_count 8.5 -> 9.4, engine_swap_run_s5b 9.4 -> 9.1). No src code names these ids.
- New cutter check (count check, `count-check.tsv`, `countcheck.ts`, `countcheck.test.ts` 5 pass): `cut.ts <id> --out <dir> --count-check` runs 13 rows in the written tree (exit 7 on a failed row): the generators' `--check` modes, `regen:all --check`, the 4 contract goldens, the CLI reference, classify-tests and gauge golden tests, and the 2 Postgres tests (`db` rows, only with COUNT_CHECK_DATABASE_URL). Fail-first: plan p16.2 at 5.1c fails 7 of the first 8 rows (public-surface passes through its 5.1a text); `regen:all --check` fails on plan p16.2 plus the named rows at 5.1c, 5.1f, 5.3 and 5.10.
- A1: 0 for every merged PR. The rows are docs, goldens, fixtures, tests and 2 generated src files. The generated files (adapter-digests.generated.ts, cli-flag-registry.generated.ts) are written by their generators, not by hand, so they are not counted. Measured as whole-file added lines against master, adapter-digests moves from 5.1g-5.3 (499 on p16.2) to its parts: 5.1a-5.1c 122, 5.1d-5.1f +89, 5.1g-5.3 +82, 5.4-5.10 +86, 6.1-6.8 +54, 7.1-7.6 +34, 8.1-8.7 +30, 9.1-9.4 +2; cli-flag-registry adds at most 7. Counted, every PR stays under 15,000.
- Proof: the count check runs on plan p16.3 at every cut 5.1c to C1-proof (42 cuts). Every non-`db` row passes on every cut, except export-surface-golden, which timed out (its own 120 s limit) on the 8 cuts run 4 at a time under load (5.1c, 5.1d, 5.6, 5.7, 6.7, 6.8, 8.3, 8.4); run alone it passes at 5.1c, 5.1f, 5.3, 5.10, 8.7 and 9.4, and it was not run alone on the other cuts. cli-goldens was killed by load once at 8.3 (exit 137) and passes on every other cut. The 2 `db` rows pass on Postgres at 5.1c, 5.1d, 5.1f, 5.3, 5.6, 5.7, 5.10, 6.7, 6.8, 7.6, 8.3, 8.4, 8.7, 9.4 and C1-proof (request-indexes 7/0, claim-committed-probe 5/0 at 5.1c). The bounded-list check has 0 findings on the 8 cuts above; the other cuts ran with it off (p16.3 changes no hand-written src). `regen:all --goldens` then `--check` is clean on every cut, and at 9.4 and C1-proof the regenerated goldens equal the merged head's. End cuts 5.1c, 5.1f, 5.3 and 5.10: every row passes. A full-unit run on plan p16.3 is not done.
- Not in this round (p16.4): the Rust-arm reds at 5.1c (import-path, reads-privacy, hidden-exact-identity) come from test members placed after the members they test; none is a privacy leak (the extra pages are the served view). The planned fix moves 9 test hub members to 5.1a, 1 reads-privacy test to 5.6, adds 2 stop pins, and adds per-cut rust-tally.tsv texts (the plan lists it as masterOnly, but master has no such file). One real gap goes with it: src/shadow/child.ts does not mark the shadow child's store as seeded from 5.1d to 9.1 (one-line override at 5.1a). Trial runs pass at 5.1c, 5.1f, 5.3 and 5.10 on the Rust arm.
- Not in this round (p16.4, coordinator ruling COORD-5.3-member-gap:1835-PST): the cut 5.3 full-unit PGLite run on plan p16.2 shows src that calls engine members the cut's engines do not define ("is not a function"), a test-copy class (test texts not at the cut that ships their change), the missing .github/workflows/rust-cli-parity.yml and the two doctor goldens. p16.4 adds an engine-member check (every engine member a cut's src calls is defined on every engine arm in that cut or an earlier one) and fixes its misses.
- Runners on plan p16 keep their plan and classify reds in the 5 files above, the gauge sequence case (5.6 on), the regen:all artifacts and hidden-exact-identity as "fixed in p16.3".

Round p16.2 (plan p16.2, cut-plan.json sha1 3c8abc4f71; coordinator ruling COORD-p16.2-bounded:1625-PST, the coordinator's, not the owner's):

- Cause: on Postgres, page-purge-journal-timeout-6511 is 26/4 on p16.1's 5.1c (the [R1 b] deadline cases hang): persistence/intent-redaction.ts calls the typed members sweepJournalChunk and readJournalCeiling, and the cut's TYPED_PREPARATION_READS lacks them. Master and the merged head give 30/0.
- New cutter check (bounded-list check, `boundedlist.ts`; `cut.ts <id|all> --bounded-check`, and every `cut.ts --out` run, exit 6 on findings, `CUT_BOUNDED_CHECK=0` skips): a cut fails when a src file outside the engine implementations calls an engine member that the merged head's bounded-reads.ts lists in a bounded set (TYPED_PREPARATION_READS, VIEW_BOUND_STORES) while the cut's copy does not. A (name, file) pair master also has is master's state, not a finding. Fail-first (`boundedlist.test.ts`, 7 pass; with a check that finds nothing, 4 fail): p16 5.1c (groupPublishStore, publicationJournalStore), p16.1 5.1c (sweepJournalChunk, readJournalCeiling). On p16.1 it found 512 findings on the 24 cuts 5.1a to 6.6 (p16: 600); on p16.2 every cut has 0, 5.1a and 5.1b with 7 accepted findings each (`bounded-allow.tsv`: member cuts of merged PR 5.1a-5.1c; the end cut lists every name; part 5's 5.1a and 5.1b commits are pushed and are not rebuilt).
- Additions (one override text of src/core/persistence/bounded-reads.ts per row, each the text before it plus one line inserted before 'listForcedCutSeqs'; `generator/p16_2.py`; no unit or file move; from 6.7 the merged head's copy lists every name):

| cut | names added to TYPED_PREPARATION_READS | caller files (src/core/ unless named) | blob |
|---|---|---|---|
| 5.1c | readJournalCeiling, sweepJournalChunk (part 5's blob 83c736c034); readRequestIndexStates | persistence/intent-redaction.ts; persistence/checkpoint-validation.ts | 0d923b520a |
| 5.1e | listSourceRecords | source-rows.ts (later also behavior-change-notice.ts 5.1i, ops/loops.ts 5.10, ops/graph-rank.ts 6.1, sources-load.ts 6.4) | 7e734bf79c |
| 5.1g | hasFenceAbsentHold, hasPositionedPageFacts, listPageTakeRowNums | persistence/canonical-projections.ts | 21f4203d7a |
| 5.1h | hasLabelledOnlyMemberAmong, readAccessTokenAttest, readOauthClientAttest, readLinkTargetPages, readPageHiddenFromWriter, readPagePrivacyHidden, readSlugFolderRules | access/labelled-only.ts, access/actor.ts, persistence/authority.ts, persistence/page-visibility.ts | edd2f78264 |
| 5.4 | hasStaleSegmentChunks, listChunkedOccurrences, listGlobalPurgeWithdrawals, normalizeFenceLines | page-body/projection.ts, page-body/ingest.ts, page-state/snapshot.ts | e4a6cd5881 |
| 5.8 | hasGuestSourceRow, readPageDatabaseOnlyReason | src/commands/guests.ts, guests/promote.ts, persistence/unbound-source.ts | 5893df55b4 |
| 5.10 | readLabelGuardTiers | trust/page-write.ts | a34f8486ca |
| 6.5 | isSharedSkillPackMember, readPageFileAliases, readPageTombstoneSourcePath | shared-skills/knowledge-guard.ts | cbc253572e |

- None of the added names is in the Postgres guard's UNBOUNDED_ALLOWED (master's or the merged head's copy).
- A1 (graph metric, one line per row): 5.1a-5.1c 14,441 -> 14,443 (5.1c 244); 5.1d-5.1f 14,317 -> 14,318; 5.1g-5.3 14,322 -> 14,324; 5.4-5.10 14,018 -> 14,021; 6.1-6.8 13,217 -> 13,218. Every PR stays under 15,000. 7.1 to 9.4 and C1-proof are byte for byte p16's trees.
- Proof at p16.2 cut 5.1c: blob check 2150 of 2150, bounded check 0 findings; bounded-reads.ts is blob 0d923b520a. Postgres (pgvector pg16): page-purge-journal-timeout-6511 30/0, typed-preparation-reads-guard-postgres 48/0. Every path's text on all 47 cuts, p16.1 against p16.2: only bounded-reads.ts changes, on 5.1c to 6.6. tsc was not re-run: the change is string entries of a Set. Part 5 owns the targeted re-proof on all 3 arms.
- Runners on cut 5.1c of plan p16 classify page-purge-journal-timeout-6511 reds as "fixed in p16.2".

Round p16.1 (plan p16.1, cut-plan.json sha1 e7973f246f; coordinator ruling COORD-p16.1-deadline:1545-PST, the coordinator's, not the owner's):

- One override text, no unit or file move: src/core/persistence/bounded-reads.ts from cut 5.1c is master's text plus the 12 VIEW_BOUND_STORES lines of the merged head's copy (blob 6b36930443, the file of part 5's commit 7002fe888c). The path's files cut stays 6.7, where the merged head's copy (which holds the same lines) replaces it. Reason: without the lines, an owner-source import reads its source's trust config through groupPublishStore without the preparation deadline; test/e2e/typed-preparation-reads-guard-postgres is 47/1 on p16's 5.1c ("groupPublishStore (engineReads view)") and 48/0 on master.
- Trees that change: only bounded-reads.ts, on the 22 cuts 5.1c to 6.6 (checked: every path's text on all 47 cuts, plan p16 against p16.1). PR-A to 5.1b and 6.7 to C1-proof are byte for byte p16's trees.
- A1 (graph metric): 5.1c 230 -> 242, so 5.1a-5.1c 14,429 -> 14,441. No other PR's A1 changes: a whole file's A1 counts its added lines against master, so 6.1-6.8 keeps 13,217, and its raw diff is 12 lines smaller because 5.1c already carries the lines.
- Proof at p16.1 cut 5.1c (blob check 2150 of 2150): tsc 0 (114 s). Postgres (pgvector pg16): typed-preparation-reads-guard-postgres 48/0; the same tree with p16's text of the file is 47/1, the groupPublishStore case. PGLite: the 9 unit files that import the file pass alone (143/0). Part 5 owns the targeted re-proof on all 3 arms.
- Runners on cut 5.1c of plan p16 classify the groupPublishStore red as "fixed in p16.1". vorflux/fullunit-driver still carries p16's cut-plan.json.

Round p16 (plan p16; cut from G b8820dcf10 on master e5bdba554e; coordinator rulings COORD-trunk-p16-AE:1320-PST and COORD-p16-proof-A:1445-PST, the coordinator's, not the owner's):

- Override texts (ruling A). One path can now carry several override texts, each from a named cut on; the latest at or before the cut wins, and a null entry ends the override. An override may name a masterOnly path, and it wins over a hub rebuild. Per-cut regenerated files are override texts, built at plan time: runtime, error-codes and types exports, the sql-text goldens _classification, _driver, facts and sources, adapter-digests.generated.ts, test/engine-parity/coverage.tsv (from 5.1a and from 5.1c) and test/engine-surface-coverage.test.ts (from 5.1c). The texts are files under parts-cutter/overrides/<cut>/<path>.blob (the blob hash is the file's content hash, so fetching this branch makes them reachable), listed in parts-cutter/overrides.tsv. 75 override entries on 7 cuts (PR-A, PR-B, 5.1a, 5.1c, 5.1d, 5.1g, 8.3). Most end with a null entry at 5.1d; test/scripts/sql-move-check.test.ts, .github/workflows/rust-engine.yml, the sync-fence-trend file and the import command keep theirs. Cuts 5.1d-9.4 need their own regenerated texts: that is second-lane scope.
- .github/workflows/rust-engine.yml (masterOnly) carries one override from PR-B to the end of the chain: the Linux matrix cell gains an unread `"part":"1/1"` field and one comment line, so test/ci-runner-routing passes. No job reads the field; CI behaviour is master's.
- Unit and file moves: 1,527 move rows in parts-cutter/moves-p16.tsv (the debug round's agents, the shadow-write capture, and round R6). R6 moves: worktreeClaimStore to 5.8, refreshPageOrigin to 5.1i, listBeliefEventsForPurgeProbe to 6.7, src/core/sync-anchor.ts and 3 engine members to 6.7. Shadow capture (ruling b): write-map READ_ONLY_MEMBERS and lockSourceForUpdate 9.2 -> 5.1a. shadow-follow-producer "exempt members" -> 5.1a; engine-swap-cli "every write family" -> 5.1c.
- Authored text for review (rulings B and D): two smokes from the debug round (deletePurgedFacts, deletePurgedTakes), two from the integration (listPendingSegmentedProjections and selectProjectionWindowJobs, both PGLiteEngine members that land at 5.1c), and an 8-line write-fence anchor section in docs/guides/engine-swap.md. The smokes reach the tree through the 5.1c override of test/engine-surface-coverage.test.ts; their text is also in parts-cutter/authored/. Each PR body flags them as authored, not copied from the merged head.
- Proof point (ruling A of COORD-p16-proof-A): cut 5.1c is the only proof point for the 5.1a-5.1c PR, on all three arms (PGLite, Rust with the addon built from the cut, Postgres). 5.1a and 5.1b stay as commits inside the PR and are not green alone: at 5.1a, 36 of the 71 proof files fail (master's old test text runs against 5.1a source in about 24 files; catalog and migration goldens are at the 5.1c state; hub tests need 5.1c units), and 5.1b's tree is file for file 5.1a's. The PR body says so: only the final head is the proof, and a bisect over master can land on a red commit. the merge agent decides how the PR merges.
- p16 proof at 5.1c: tsc 0 (163 s). 70 of the 71 proof files pass alone; the 71st, agent-register-guards, is a known environment failure that also fails on master. Postgres: shadow-write-compare 224/0, schema-catalog-golden plus managed-atom-regressions 48/0, the doctor hot-check and json goldens 2/0 with TMPDIR=/tmp. fix-wave-4-integration X1 is a timing flake that also fails 2 of 6 runs on the merged head. The full-unit runs of cut 5.1c on all three arms are the runners' work: fullunit/README.md, "Plan p16 runner sheet".
- A1 per merged PR on plan p16 (graph metric): 5.1a-5.1c 14,429 (5.1a 14,199, 5.1c 230; p15 14,270); 5.1d-5.1f 14,317; 5.1g-5.3 14,322; 5.4-5.10 14,018; 6.1-6.8 13,217; 7.1-7.6 4,883; 8.1-8.7 5,602; 9.1-9.4 7,050; PR-A, PR-B and PR-8 148 together. All under 15,000.
- Cutter: parts-cutter/cut.ts reads the multi-entry overrides; plans with one non-null entry per path behave as before (the p15 plan cuts 6.8 to the same 2871 copied files). generator/p16.py rebuilds the plan from p15 plus the move and override inputs.

Round p15 (plan p15c; cut from G b8820dcf10 on master e5bdba554e):

- E1, purge redaction to 5.1a (COORD-p14-E:0200-PST): the redaction fix and its dependency closure move to 5.1a: 709 nodes, 9,039 A1, of which 5,125 A1 was already in 5.1a-5.1c. To stay under the cap, part 5 is re-split: 4,321 A1 moves 5.1a-5.1c -> 5.1d, 1,024 A1 moves 5.1f -> 5.1g and 736 A1 moves 5.3 -> 5.4. No Rust store change is needed. The privacy test passes 3/0 (PGLite, Postgres and the parity file) on 5.1a, 5.1b, 5.1c, 5.1f, 5.3, 5.10, 6.8 and 7.6, and fails first on round p14's 5.1a (Postgres and the parity case leak the claim into belief_events). On the Rust arm it stops on a typed `raw_sql` refusal on every cut from 5.1a to 7.6; it is equal to PGLite only at 8.7 and 9.4. So the Rust arm does not prove the redaction until part 8.
- p15b, ordering fixes found by the first p15 proof: test/raw-sql-skip.test.ts 9.4 -> 6.7; beginSnapshotRead 8.5 -> 6.5 (with src/core/knowledge-guard.ts at 6.5, so claimNextWrite's requireTransactions check at journal.ts:757-760 sees it); listGuestSourceIds 8.3 -> 6.7; readSourcePurgeFlags 8.5 -> 7.3.
- p15c, member-table rule: a member's rows in the member tables (STORE_MEMBERS, the member-access lists, engine-surface-coverage) now land at the cut that serves the member, and an interface row lands with its prototype. Moves: 390 list rows to the served cut, 164 interface rows to the prototype cut, 45 table rows to the store cut, 3 store definitions to the Rust cut, 1 jobsHealth row and 1 hub split. Five members whose store lands before their Rust handler (readAccessTokenMemberGrant, readAccessTokenReceiptGrant, readOAuthClientReceiptGrant, readSharedSkillServingEpoch, readGraduationGateRow) take their rows down to the store cut. A probe that reads every member table on all 43 cuts finds no row that lands before or after its member (round p15 probe 43/43; round p14 had 164 interface-before-prototype rows, 390 listed-not-served rows and 9 non-monotonic store and served rows).
- jobsHealth: 5.1i -> 6.3. In round p14 the index.ts hub key for jobsHealth was deleted at 5.1i but the jobs.ts re-export landed only at 6.3, so queue health was not served at 5.1i-6.2.
- Found by the p15c re-proof, test-only (A1 0): in the hub test/helpers/postgres-engine-sql-cases.ts, the OOS entry accessGrants 5.1f -> 5.1e (5.1e tsc TS2339 at lines 623-624: the DOMAIN_OF rows of readAccessTokenMemberGrant and readOAuthClientReceiptGrant, moved to 5.1e by the member-table rule, name it). The rule now moves an OOS entry down to the earliest DOMAIN_OF row that names it; no other row needed a move.
- Late members: parts-cutter/late-member-allow.tsv (decision, option 1) allows the 17 purge-registry members at 8.1-8.5 that fact-purge-path-members.ts and purge-path-members.ts name early (25 rows). latemember.ts then reports 434 findings (459 without the list). Against round p14 there are 5 new rule A findings; each is a typed refusal or runs inside a transaction that the Rust engine refuses before its member is served, so none can write early. The classification is parts-cutter/proof/latemember-p15.md.
- Cuts that look odd: 5.1b is empty of A1 (the re-split took its source into 5.1a and 5.1d), and 5.1a holds 14,040 of the 14,270 A1 in 5.1a-5.1c.

A1 method. A1 = lines added in non-test source files under src/, rust/, scripts/ and admin/ (paths under a `test/` or `tests/` folder, `.md` files and `*.generated.ts` excluded). For a whole file it is git's added-line count against master. For a hub file cut by unit it counts, per unit, the lines whose trimmed text is not already in master's copy of that unit, so a moved or re-indented line does not count. Raw = `git diff --numstat` added lines between the previous merged PR's end-cut tree and this one, under src/ and rust/ only, test folders excluded (every changed line counts as added, moved lines count). Both per merged PR on plan p15 (A1 / raw): 5.1a-5.1c 14270 / 16596; 5.1d-5.1f 14319 / 15677; 5.1g-5.3 14396 / 16431; 5.4-5.10 13981 / 15115; 6.1-6.8 13173 / 14879; 7.1-7.6 4894 / 5753; 8.1-8.7 5707 / 6707; 9.1-9.4 7098 / 4936. Four PRs are over 15K by the raw count and none is over 17,000; 5.1a-5.1c is closest (404 under). Hub units the p14 moves split are measured on the merged head's unit text against master's. the coordinator's ruling A (COORD-cap-method-A:2148-PST, the coordinator's ruling): the cap stays measured by A1. No PR may go over 15,000 A1 after any later addition, and a PR whose raw count goes over 17,000 comes back as a decision. Each PR body gives both numbers and names the method in one line.

Additions beyond the cut (taken into the cutter plan 9:50 PM PST Sat Dec 5; applied per PR on top of that PR's end cut; mechanism due with the Mon Dec 7 10:00 AM PST ready):

- 7.1-7.6 (COORD-cutter-p7-input:2135-PST): part 7's commits 2ce50e5eb3 (tests only, three-engine tests for the dated history reads) and 8e5b6e4db8 (source: typed members listEntityDatedFacts and listMentionedEntityDatedFacts) from vorflux/part7-1-6, plus 508c98b100 (head 508c98b10082893fa1be44cabe371280b27eb5d9, COORD-cutter-p7-22:2225-PST), which adds the goldens sql-text/fact-cache-watermark.json and trust-generation.json at 7.2 (blobs 5fa21fbd84 and b717a30c54, equal to b8820dcf10). A1 4949 -> about 5560 (+611/-163, measured on round p13). pglite-engine.ts and postgres-engine.ts each grow 2 lines; the module-size rows cover them at the measured size.
- 5.1a-5.1c and every later cut (COORD-p5-branchwide:2145-PST): part 5's two branch-wide Rust fixes, one commit each with a fail-first test: (1) Rust readSyncAdmissionSettingRow keeps the set_at that writeSyncAdmissionStamp stores; (2) a Rust fact-embedding batch on a shared transaction handle can no longer pair old text with a new version. They also go into rust-engine/main at sync 9 by plain merge. SHAs: pending from part 5.
- Registries (COORD-cutter-registries:2210-PST, taken 10:15 PM PST Sat Dec 5): test/engine-parity/rust-tally.tsv and collate-rust-stops.md (absent on master) and test/engine-parity/coverage.tsv and test/postgres-unit-arms.txt (master's copy) are in the plan's masterOnly list, so no cut carries their part rows, and the Rust-arm parity files throw 'has no row' unless GBRAIN_TEST_PARITY_TALLY_OUT is set. Fix: guards.ts writes them as per-PR rows for every part PR in the Mon Dec 7 10:00 AM PST guard-row drop; lanes do not hand-roll them.
- Goldens (same message): test/fixtures/goldens/sql-text/fact-cache-watermark.json and trust-generation.json are absent on master and in masterOnly, so 7.2's test/engine-sql-fact-cache-watermark.test.ts has no golden on any cut. Fix: both move from masterOnly to 7.1-7.6 (7.2), taken from part 7's commit when it arrives; the 7.1-7.6 golden list gains both. Confirmed with the manifest SHA in the Mon 10:00 AM ready.
- Outside-review items that part 5 assigns to members outside 5.1a-5.1c: recorded against the owning PR in section 3 when the list arrives.

## 1. Refs and rules

- master: e5bdba554e633c1412118a60ae6ca473e8baa35b. rust-engine/main: b8820dcf10524cd0e27a5f38de3e4b07009617f4 (sync 8 head; the final regeneration reruns on the pushed head).
- The plan names rust-engine/main b8820dcf10 (sync 8, master e5bdba554e). The pushed head is now c75cce9076 (sync 9, which merges master af096d47f4). Every cut, gap and proof figure here is for b8820dcf10; none is re-measured on c75cce9076. The final regeneration reruns on the pushed head.
- rust-engine/main b8820dcf10 already merges master e5bdba554e, so the gap is its tree against master. Gap = `git diff -M e5bdba554e b8820dcf10` minus the trunk-only files: 3785 paths (1651 added, 2122 changed, 12 deleted). A1 (non-test source lines added under src/ and rust/, hub units included) = 87986.
- Supersedes manifest cf469ac1f8. The coordinator's ruling (cuts-runtime A): each `B:<member>` bundle carries its full implementation, Rust `mod`/`use` edges are in the graph, and section 11 proves every cut at runtime, not by typecheck only.
- Unit of placement: a whole file, or one unit of a hub file. A hub file is cut by unit: top-level statements, class/interface/type members, object and array entries, and the cases (test/describe calls) of a test file. Every BrainEngine member (its interface entry, both engine classes' methods, its member tables) moves as one bundle `B:<member>`.
- Edges (a needs b): imports (named, namespace, dynamic, re-exports, `import()` types); member use (a `.member` access or a member name in a type or a test string) -> the bundle that declares that member, for members whose declaration is new or changed; napi calls -> the Rust export; same-file and same-class (`this.x`) references inside hub files; master callers a gap change breaks (compat edges); and every edge that typecheck on a cut named and the static graph missed (`overrides.tsv`, each with the cut and the error that named it).
- Placement: each import cycle (strongly connected group) lands whole. A source group lands at the earliest PR among its users (or as early as its own needs allow if no gap file uses it). A test lands with the latest PR whose members it needs, and never later than a source change that breaks its master version. Each label then splits at 4,900 A1 in need order (5.1a, 5.1b, ...); a cycle is never split. Under the 15K cap, adjacent cuts of one part then merge, in chain order, into one PR that ends at an existing cut (section 0); no unit moves.
- Proof: for every PR in chain order, the tree master + all PRs up to and including it, built with the cut tool, passes `tsc --noEmit`, `cargo check` of the addon crates, `gbrain init --pglite`, `gbrain init --rust` and the PR's own parity tests with the Rust arm required (section 11). Each PR still runs its full own tests and the 3-arm parity tests in CI.
- Every PR: its own tests from this list, parity tests on 3 arms in CI, `bun run verify`, `bun run typecheck`, byte-identical output, no new shadow features, about 15K source lines (A1; test and fixture lines do not count; owner go-ahead 6:36 PM PST Sat Dec 5, see section 0, Merged PRs). A PR that adds an addon test file adds its lane to rust-engine.yml and its weight to scripts/rust-engine-pool-weights.tsv in the same commit.
- Cutting ahead: cut each PR on top of the branch of the PR before it in chain order (`cut <id>` gives that whole tree). A stacked PR gets rust-engine.yml on `pull_request`; test.yml runs only into master. When a dependency lands (squash), merge master into the next branch (plain merge, no force-push), rerun the cheap tier, then it is ready for its slot.

## 2. PRs

Chain order is the order of this table. `cut <id>` builds master + every PR up to and including `<id>`. Level = longest chain of PRs under it (0 = needs nothing but master). A1 = non-test source lines added, hub entries included (no separate hub share). Proof = the runtime proof of that cut: tsc, cargo check, addon build, `gbrain init` on PGLite and Rust, its own parity tests (section 11). Dates are the model in section 8 (best / middle / worst).

| id | title | level | depends on | files | hub units | A1 | test lines | proof | lands best / middle / worst |
|---|---|---:|---|---:|---:|---:|---:|---|---|
| PR-A | Backup round-trip test fix (test only) | 0 | - | 2 | 0 | 0 | 12 | fail | Mon Dec 7 10:00 PST / Tue Dec 8 13:00 PST / Thu Dec 10 18:00 PST |
| PR-B | Split the macOS Rust addon pool into two parallel cells (CI only) | 0 | - | 2 | 5 | 90 | 28 | fail | Mon Dec 7 13:00 PST / Tue Dec 8 15:00 PST / Fri Dec 11 08:00 PST |
| PR-8 | Doctor search skips purge-marked pages on every engine (nightly #8) | 0 | - | 3 | 0 | 58 | 0 | fail | Mon Dec 7 15:00 PST / Tue Dec 8 17:00 PST / Fri Dec 11 12:00 PST |
| 5.1a | Rust engine persistence: claims, effects, checkpoints and their callers (5.1 part 1 of 9) | 0 | - | 164 | 2604 | 14199 | 1022 | fail | Thu Dec 10 08:00 PST / Fri Dec 11 10:00 PST / Mon Dec 14 15:00 PST |
| 5.1b | Rust engine shared members and hub entries (5.1 part 2 of 9) | 1 | 5.1a | 0 | 0 | 0 | 0 | fail | Thu Dec 10 08:00 PST / Fri Dec 11 10:00 PST / Mon Dec 14 15:00 PST |
| 5.1c | Rust engine access, grants, OAuth, secret store and private pages (5.1 part 3 of 9) | 2 | 5.1b | 38 | 16 | 230 | 522 | fail | Thu Dec 10 08:00 PST / Fri Dec 11 10:00 PST / Mon Dec 14 15:00 PST |
| 5.1d | Rust engine page, list, chunk and segmented-write members (5.1 part 4 of 9) | 3 | 5.1c | 37 | 404 | 7439 | 113 | fail | Thu Dec 10 10:00 PST / Fri Dec 11 13:00 PST / Mon Dec 14 18:00 PST |
| 5.1e | Rust engine page, list, chunk and segmented-write members (5.1 part 5 of 9) | 4 | 5.1d | 26 | 771 | 3085 | 182 | fail | Thu Dec 10 10:00 PST / Fri Dec 11 13:00 PST / Mon Dec 14 18:00 PST |
| 5.1f | Rust engine access, grants, OAuth, secret store and private pages (5.1 part 6 of 9) | 5 | 5.1e | 27 | 983 | 3793 | 271 | fail | Thu Dec 10 10:00 PST / Fri Dec 11 13:00 PST / Mon Dec 14 18:00 PST |
| 5.1g | Rust engine access, grants, OAuth, secret store and private pages (5.1 part 7 of 9) | 6 | 5.1f | 64 | 1624 | 5555 | 463 | fail | Thu Dec 10 13:00 PST / Fri Dec 11 15:00 PST / Tue Dec 15 08:00 PST |
| 5.1h | Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (5.1 part 8 of 9) | 7 | 5.1g | 55 | 1974 | 4834 | 499 | fail | Thu Dec 10 13:00 PST / Fri Dec 11 15:00 PST / Tue Dec 15 08:00 PST |
| 5.1i | Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (5.1 part 9 of 9) | 8 | PR-B, 5.1h | 211 | 2884 | 1563 | 20441 | fail | Thu Dec 10 13:00 PST / Fri Dec 11 15:00 PST / Tue Dec 15 08:00 PST |
| 5.2 | Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate | 9 | 5.1i | 20 | 429 | 1004 | 137 | pass | Thu Dec 10 13:00 PST / Fri Dec 11 15:00 PST / Tue Dec 15 08:00 PST |
| 5.3 | Rust engine page, list, chunk and segmented-write members | 10 | 5.2 | 54 | 803 | 1366 | 3958 | pass | Thu Dec 10 13:00 PST / Fri Dec 11 15:00 PST / Tue Dec 15 08:00 PST |
| 5.4 | Rust engine page, list, chunk and segmented-write members | 11 | 5.3 | 81 | 492 | 2806 | 1158 | pass | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST |
| 5.5 | Rust engine shared members and hub entries | 5 | 5.1e | 3 | 57 | 144 | 15 | pass | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST |
| 5.6 | Rust engine page, list, chunk and segmented-write members | 12 | 5.4, 5.5 | 56 | 550 | 1723 | 1902 | pass | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST |
| 5.7 | Rust engine access, grants, OAuth, secret store and private pages | 13 | 5.6 | 92 | 610 | 1380 | 2751 | pass | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST |
| 5.8 | Rust engine access, grants, OAuth, secret store and private pages | 14 | 5.7 | 78 | 843 | 2307 | 3527 | pass | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST |
| 5.9 | Rust engine chronicle ledgers, dream cycle and briefs | 13 | 5.6 | 14 | 236 | 1850 | 125 | pass | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST |
| 5.10 | Rust engine chronicle ledgers, dream cycle and briefs | 14 | 5.7, 5.9 | 100 | 1814 | 3808 | 2795 | pass | Thu Dec 10 15:00 PST / Fri Dec 11 17:00 PST / Tue Dec 15 12:00 PST |
| 6.1 | Rust engine links, mentions, backlinks and timeline reads | 15 | 5.10 | 47 | 1194 | 1987 | 2407 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 6.2 | Rust engine links, mentions, backlinks and timeline reads | 16 | 5.8, 6.1 | 33 | 602 | 294 | 5499 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 6.3 | Rust engine job queue, telemetry, notifier and spend log | 17 | 6.2 | 43 | 1018 | 1355 | 1658 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 6.4 | Rust engine job queue, telemetry, notifier and spend log | 18 | 6.3 | 71 | 271 | 620 | 5998 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 6.5 | Rust engine persistence: claims, effects, checkpoints and their callers | 18 | 6.3 | 43 | 167 | 782 | 2312 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 6.6 | Rust engine persistence: claims, effects, checkpoints and their callers | 19 | 6.5 | 23 | 33 | 146 | 22 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 6.7 | Rust engine persistence: claims, effects, checkpoints and their callers | 19 | 6.4, 6.5 | 218 | 1510 | 4205 | 5615 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 6.8 | Rust engine doctor checks | 20 | PR-8, 6.7 | 197 | 1711 | 3828 | 3933 | pass | Thu Dec 10 17:00 PST / Fri Dec 11 20:00 PST / Tue Dec 15 15:00 PST |
| 7.1 | Rust engine facts, fences and fact embeddings | 21 | 6.8 | 40 | 897 | 899 | 3642 | pass | Thu Dec 10 20:00 PST / Sat Dec 12 08:00 PST / Tue Dec 15 18:00 PST |
| 7.2 | Rust engine facts, fences and fact embeddings | 22 | 7.1 | 75 | 585 | 1212 | 3188 | pass | Thu Dec 10 20:00 PST / Sat Dec 12 08:00 PST / Tue Dec 15 18:00 PST |
| 7.3 | Rust engine page, fact, belief and retention purge | 23 | 7.2 | 74 | 342 | 1048 | 5574 | pass | Thu Dec 10 20:00 PST / Sat Dec 12 08:00 PST / Tue Dec 15 18:00 PST |
| 7.4 | Rust engine repair plans and repairs | 24 | 7.3 | 36 | 690 | 765 | 4960 | pass | Thu Dec 10 20:00 PST / Sat Dec 12 08:00 PST / Tue Dec 15 18:00 PST |
| 7.5 | Rust engine repair plans and repairs | 25 | 7.4 | 92 | 311 | 882 | 2337 | pass | Thu Dec 10 20:00 PST / Sat Dec 12 08:00 PST / Tue Dec 15 18:00 PST |
| 7.6 | Rust engine write journal | 20 | 6.7 | 9 | 52 | 77 | 183 | pass | Thu Dec 10 20:00 PST / Sat Dec 12 08:00 PST / Tue Dec 15 18:00 PST |
| 8.1 | Rust engine derived generations and rebuilds | 25 | 6.6, 7.4 | 73 | 404 | 607 | 5403 | pass | Fri Dec 11 08:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 08:00 PST |
| 8.2 | Rust engine search, embeddings, slot history and eval harness | 26 | 7.5, 8.1 | 142 | 399 | 1576 | 9104 | pass | Fri Dec 11 08:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 08:00 PST |
| 8.3 | Rust engine managed sync, sources and topology | 26 | 7.5, 8.1 | 148 | 470 | 833 | 8712 | pass | Fri Dec 11 08:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 08:00 PST |
| 8.4 | Rust engine managed sync, sources and topology | 27 | 8.2, 8.3 | 74 | 97 | 300 | 7560 | not run | Fri Dec 11 08:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 08:00 PST |
| 8.5 | Rust engine trust tiers, beliefs, contradictions, decide store and withdrawals | 28 | 8.4 | 181 | 867 | 1568 | 18746 | not run | Fri Dec 11 08:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 08:00 PST |
| 8.6 | Rust engine takes reads and take proposals | 29 | 8.5 | 46 | 377 | 533 | 7291 | not run | Fri Dec 11 08:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 08:00 PST |
| 8.7 | Rust engine shared skills and group publish | 30 | 7.6, 8.6 | 100 | 138 | 185 | 16264 | pass | Fri Dec 11 08:00 PST / Sat Dec 12 10:00 PST / Wed Dec 16 08:00 PST |
| 9.1 | Engine swap and shadow writes on the Rust engine | 20 | 6.7 | 59 | 27 | 3878 | 1046 | not run | Fri Dec 11 10:00 PST / Sat Dec 12 13:00 PST / Wed Dec 16 12:00 PST |
| 9.2 | Engine swap and shadow writes on the Rust engine | 31 | 8.7, 9.1 | 65 | 0 | 443 | 7162 | not run | Fri Dec 11 10:00 PST / Sat Dec 12 13:00 PST / Wed Dec 16 12:00 PST |
| 9.3 | Rust owner-process IPC, serve and CLI member enforcement | 31 | 8.7 | 85 | 136 | 426 | 14274 | not run | Fri Dec 11 10:00 PST / Sat Dec 12 13:00 PST / Wed Dec 16 12:00 PST |
| 9.4 | Remaining Rust engine callers, the Rust census and research docs | 32 | 9.2, 9.3 | 279 | 132 | 2303 | 11851 | pass | Fri Dec 11 10:00 PST / Sat Dec 12 13:00 PST / Wed Dec 16 12:00 PST |
| C1-proof | Fresh `gbrain init --rust` proof test and its CI step (test and CI only) | 33 | 9.4 | 1 | 0 | 0 | 554 | pass | Fri Dec 11 13:00 PST / Sat Dec 12 15:00 PST / Wed Dec 16 15:00 PST |
| 11064 | Page-twin parity test: same-millisecond write tie (test only; open, waiting for its slot) | 0 | - | 3 | 0 | 0 | 56 | not cut here | Sat Dec 5 10:00 PST / Sat Dec 5 13:00 PST / Sat Dec 5 18:00 PST |
| 11087 | Rust vector search keeps memory bounded on a long run of equal distances (the vector search tie fix) | 0 | - (on master) | 1-2 | 0 | landed | landed | not cut here | landed Sat Dec 5 12:51 PM PST (3519bdd670) |
| 11109 | Rust page-body purge stops reading every manifest row once per purge chunk (the page purge memory fix) | 0 | - (on master) | 2-3 | 0 | landed | landed | not cut here | landed Sun Dec 6 3:39 AM PST (1112476aa1) |
| PS | Projection status read through a typed member, so Rust no longer refuses it silently | after 8.1 | 8.1 | small | 0 | under 100 | new | not cut here | after 8.1 |

Totals: 43 part PRs (ids 5.x to 9.x, 5.1 split into 5.1a to 5.1i) + PR-A + PR-B + PR-8 + C1-proof = 47 rows cut by the tool; + 11064, the two landed memory fixes (11087, 11109) and PS (not in the gap) = 51 PRs. A1 in part PRs: 87838. Largest PR: 5.1a, 14199 A1 each.

## 3. Must-fix and must-check items (full text)

### 3.1 Vector search memory on ties (landed: https://github.com/garrytan/gbrain/pull/11087)

- Landed on master Sat Dec 5 12:51 PM PST (3519bdd670), before 9.1 and 9.2 as required. It is in this plan's master base e5bdba554e and in the merged head, so every cut carries it. The rest of this section is the record from before the fix.

- Source: PR 10877 (part 1, merged) named deferral, outside voice 1: "When many chunks share one embedding, the Rust vector search loads every page in that tie group before it applies the result window, so a small result limit does not bound memory. Postgres sorts with a limit and does not have this cost. ... Fix: ... stores the chunk id in the vector index, with a fail-first test ... This must be fixed before any opt-in engine swap." Tracked open in internal/docs/designs/rust-engine/status.md:92.
- State today (read from the code, same on master and main; master's line numbers are 7 lower): ea51c826c3 (Intake E) already stops the page reads at the window: a tied run reads pages one at a time, only as far as the window takes them. What is still unbounded by the limit:
  - rust/crates/gbrain-store/src/vectors.rs:1123 (`window_walk`): `unresolved.extend(in_chunk_id_order(...))` takes the whole run of equal distances at once.
  - vectors.rs:1069-1090 (`in_chunk_id_order`): to order a run by chunk id it reads the chunk record of every vector in the run (`read.get(&keys::chunk(stored.id, stored.chunk_index))`, :1084), because the vector index holds (page id, chunk index), not the chunk id. A run of N tied vectors costs N chunk-record reads and N entries in memory before the first page is taken, whatever the limit.
- Failing input: one source with many chunks that share one embedding (for example 50,000 chunks with the same vector), `searchVector` with `limit: 1`. Expected: reads and memory bounded by the window (`offset + max(limit * 5, 100)`). Actual: every chunk record in the tie run is read and held.
- Fix (from the deferral): store the chunk id in the vector index (`VectorIndex.chunks`), so a run orders by id with no record reads, and take a run in window-sized slices (select the k smallest ids, not the whole run).
- Fail-first test: a Rust unit test in vectors.rs beside `the_window_takes_tied_chunks_by_chunk_id` (:2699), with a counter like `tests::note_retained`, asserting chunk-record reads and retained entries for a 10,000-vector tie with limit 1 stay under the window, red on master. Output must stay byte-identical (`bounded_scan_matches_full_scan_on_ties_nan_factors_and_offsets`, :2509, and the parity suite).
- No repro was run for this manifest; the first commit of the fix is the fail-first test.

### 3.2 Page-body purge memory (landed: https://github.com/garrytan/gbrain/pull/11109)

- Landed on master Sun Dec 6 3:39 AM PST (1112476aa1), before 9.1 and 9.2 as required. It landed after this plan's master base e5bdba554e and is not in the merged head b8820dcf10, so the cuts do not carry it; the part PRs pick it up when they update to a newer master. The rest of this section is the record from before the fix.

- Source: PR 10877 named deferral, outside voice 3: "A purge on a large source reads every text record of the source, bodies included, into memory, and it does that again for each chunk it purges. Postgres reads 4096 rows from a cursor. ... Fix: lands on the Rust trunk with this part's fix commit (read from the cursor, stop early, same 4096-row and byte limits, and decode a text only when the row needs it). Two smaller reads in the same sweep, the named-text check and the live-record check, still read every manifest row (no bodies); they need an index by content hash and stay open. This must be fixed before any opt-in engine swap." Tracked open in status.md:93.
- State today (same file on master and main): the body half is fixed (cursor and 4096-row limit, tests `a_claim_sweep_chunk_reads_its_rows_not_the_whole_source` purge_sweep.rs:336 and `..._has_the_rows_order_and_cursor_of_the_whole_source_read` :365). Still open:
  - rust/crates/gbrain-store/src/page_body/purge_sweep.rs:50 `named_texts`: collects every manifest row of every page of every source into a HashSet.
  - purge_sweep.rs:58 `recorded_by_live`: collects every live staging's recorded texts.
  - Both run on every claim-sweep statement (`sweep_page_texts_for_claims`, :226, calls at :240 and :246), on every `delete_page_segment_texts` (:197, calls at :204-205), and in purge_probe.rs:79-80 and :113. So one page purge over a source with M manifest rows holds O(M) entries once per 4096-row chunk it sweeps.
- Failing input: a brain with a large segmented source (for example 100,000 manifest rows) and a page purge whose claim sweep needs several chunks. Expected: memory bounded by the 4096-row chunk. Actual: every manifest row is read and held once per chunk.
- Fix (from the deferral): an index keyed by (source, content hash) so the named check and the live check look up only the shas of the current chunk.
- Fail-first test: a Rust unit test with a manifest-row read counter (like `probe::TEXTS_READ`), asserting one sweep chunk reads manifest rows only for its own shas, red on master. No repro was run for this manifest.

### 3.3 Part 6 must-check: a backup under a symlinked temp folder on macOS

- Finding: test/backup-rust-roundtrip.test.ts fails 22 of 25 tests when TMPDIR is reached through a symlink, with `AgentInstallError: Refusing a symlink in managed path: <TMPDIR>` (from `makeHome` in the test fixture, thrown by the managed-path check in `privateWrite`; first frame `state.ts:79`, from `restoreRustBackup`). With a real TMPDIR, 25 of 25 pass.
- Why it matters: on macOS, /tmp is a symlink to /private/tmp, and the default TMPDIR is under /var/folders, reached through /var -> /private/var. A user's managed path there may hit the same refusal.
- Check, before part 6 opens: show whether a real macOS run (the darwin cells of rust-engine.yml) refuses a backup under the default TMPDIR and under /tmp. Owner: the trunk session. If it refuses, the fix is a must-fix of 6.6 (it carries src/core/backup/rust-snapshot.ts), not a note.

### 3.4 Slot history on a Rust brain: 7.2 owns the dated-fact reads, part 8 owns only readUnslottedTransitionRows

- 7.2 (gbra574) owns `readMentionedEntityDatedFacts` and `listEntityDatedFacts`: a typed member for the dated-fact relevance read (SQL once in src/core/engine-sql/, the Rust store member and its store read), with a fail-first test on all 3 arms (PGLite, Postgres, Rust) that fails before the member and passes after it. Until 7.2 lands, `readMentionedEntityDatedFacts` refuses by name on Rust, and its known-gap row is temporary, owned by 7.2; 7.2 removes the row. This is new work, not in the gap: the cut places no file for it. test/facts-slot-history-gbra574.test.ts lands with slot-history.ts in 8.2 and gets its addon lane there.
- Part 8 (row 8.2: search, embeddings and slot history) owns only `readUnslottedTransitionRows`. Named loss until then: "On Rust, a slot does not close at a later unslotted transition (GST-5166); PGLite and Postgres close it. Pinned by a parity case; closes in part 8 before the opt-in swap." The parity case is test/engine-parity/slot-ends-unslotted-gap.test.ts; src/core/search/slot-ends.ts and slot-history.ts skip only that read on Rust (a typed `lacksRawSql` check), so PGLite and Postgres behave as on master.
- Master behavior on PGLite and Postgres does not change in either PR.

### 3.5 Addon test files with no CI lane (named loss)

"14 Rust addon test files run in no CI job with the addon (10 need PostgreSQL, 4 are red); the push gate lists them and fails if the list grows." The rows live in scripts/trunk/addon-test-gaps.tsv on rust-engine/main, each with its reason. Plan: rust-owner-ipc and backup-rust-older-format get test-only fixes and lanes in the next main sync after sync 7; backup-rust-roundtrip waits for 3.3; facts-slot-history-gbra574 gets its lane in 8.2 (3.4); the 10 PostgreSQL-only files wait for a PostgreSQL-backed addon lane, targeted at the first main sync after part 5 lands.

## 4. Before part 5

- 11064: page-twin test fix (the 9d6ebbc3ff half of PR-A): test/engine-parity/page-twin.test.ts, the stampUpdatedAt fixture in test/engine-parity/harness.ts, a changelog.d fragment. Open; waits for its slot.
- PR-A: f9f9671207, the backup round-trip test fix (test/backup-rust-roundtrip.test.ts, test/helpers/rust-reopen.ts). Note: rust-reopen.ts is the helper whose output carries the `titles` field that test/backup-rust-older-format.test.ts does not expect; check both tests together.
- PR-B: CI pool split, 267d3da114 + 4ba7ad3221 (rust-engine.yml pool split, scripts/rust-engine-pool-split.ts, pool weights, two workflow tests). Sequence with open PR 10940 (same workflow).
- PR-8: cde9dc4e4f, nightly #8 doctor search (58 A1).

## 5. Open master PRs that overlap

- 10712 (engine swap run part 1) and main's src/core/engine-swap/* are two versions of the same files. Decide before 9.1 is cut: land 10712 and rebase 9.1/9.2 on it, or close it for 9.1/9.2.
- 10835 and 10840 change src/shadow/wrapper.ts, write-capture.ts and attach.ts, which 9.2 also changes.
- 10940 and PR-B both change rust-engine.yml.

## 6. Per-PR file lists

Whole files per PR (path, A1, test lines). Hub files are cut by unit: the units each PR adds are listed in `docs/handoff/parts-cutter/cut-plan.json` (field `hubs`) and in `docs/handoff/parts-5-9-units.tsv` (pr, file, unit). The cut tool applies both.

### PR-A: Backup round-trip test fix (test only)

Depends on: master only. Files 2, hub units 0, A1 0, test lines 12.

```
test/backup-rust-roundtrip.test.ts	0	8
test/helpers/rust-reopen.ts	0	4
```

### PR-B: Split the macOS Rust addon pool into two parallel cells (CI only)

Depends on: master only. Files 2, hub units 5, A1 90, test lines 28.

```
scripts/rust-engine-pool-split.ts	90	0
test/scripts/ci-runner-routing.test.ts	0	4
```

Hub units: test/scripts/rust-engine-addon-shards-workflow.test.ts (5)

### PR-8: Doctor search skips purge-marked pages on every engine (nightly #8)

Depends on: master only. Files 3, hub units 0, A1 58, test lines 0.

```
rust/crates/gbrain-store/src/cli_reads/doctor_search.rs	3	0
rust/docs/store/cli-reads-doctor-search.md	0	0
src/core/engine-sql/doctor-search.ts	55	0
```

### 5.1a: Rust engine persistence: claims, effects, checkpoints and their callers (5.1 part 1 of 9)

Depends on: master only. Files 164, hub units 2604, A1 14199, test lines 1022.

```
rust/crates/gbrain-napi/src/families/embedding_catalog.rs	42	0
rust/crates/gbrain-napi/src/families/journal.rs	14	0
rust/crates/gbrain-store/src/facts.rs	1	0
rust/crates/gbrain-store/src/facts/doctor.rs	59	0
rust/crates/gbrain-store/src/facts/embed_backfill.rs	313	0
rust/crates/gbrain-store/src/journal.rs	59	0
rust/crates/gbrain-store/src/pages.rs	43	0
rust/crates/gbrain-store/src/trust/fingerprint.rs	24	0
rust/crates/gbrain-store/src/trust/withdrawals.rs	29	0
scripts/build-pglite-fresh-schema.ts	3	0
scripts/persistence/matrix-cases.ts	1	0
src/commands/engine-shadow-replay.ts	1	0
src/core/belief/backfill.ts	11	0
src/core/belief/changes.ts	1	0
src/core/belief/ledger.ts	1	0
src/core/belief/legacy-fingerprint.ts	45	0
src/core/belief/preimages.ts	3	0
src/core/belief/purge.ts	41	0
src/core/belief/state.ts	28	0
src/core/engine-capabilities.ts	9	0
src/core/engine-sql/applied-watermark-reads.ts	111	0
src/core/engine-sql/belief-ledger.ts	178	0
src/core/engine-sql/belief-purge-ledger.ts	155	0
src/core/engine-sql/belief-purge.ts	54	0
src/core/engine-sql/belief.ts	4	0
src/core/engine-sql/checkpoint-validation.ts	39	0
src/core/engine-sql/cli-reads-import.ts	161	0
src/core/engine-sql/cli-reads-ops.ts	278	0
src/core/engine-sql/config.ts	7	0
src/core/engine-sql/content-setup.ts	24	0
src/core/engine-sql/derived-generations.ts	249	0
src/core/engine-sql/doctor-checkpoints.ts	3	0
src/core/engine-sql/doctor-persistence.ts	18	0
src/core/engine-sql/dream-cycle.ts	398	0
src/core/engine-sql/facts-doctor.ts	316	0
src/core/engine-sql/facts.ts	115	0
src/core/engine-sql/fence-holds.ts	70	0
src/core/engine-sql/git-durability.ts	132	0
src/core/engine-sql/git-holds.ts	28	0
src/core/engine-sql/graph-rank.ts	4	0
src/core/engine-sql/group-publish-store.ts	210	0
src/core/engine-sql/list-reads.ts	533	0
src/core/engine-sql/managed-connector-statements.ts	106	0
src/core/engine-sql/managed-sync-store.ts	448	0
src/core/engine-sql/memory-mutation-reads.ts	135	0
src/core/engine-sql/op-checkpoint.ts	112	0
src/core/engine-sql/page-purge-journal.ts	114	0
src/core/engine-sql/page-purge.ts	190	0
src/core/engine-sql/page-visibility.ts	75	0
src/core/engine-sql/persistence-declaration.ts	6	0
src/core/engine-sql/persistence-effect-worker.ts	160	0
src/core/engine-sql/persistence-housekeeping.ts	296	0
src/core/engine-sql/persistence-journal.ts	164	0
src/core/engine-sql/persistence-owner-scans.ts	123	0
src/core/engine-sql/persistence-state.ts	22	0
src/core/engine-sql/persistence-upkeep.ts	203	0
src/core/engine-sql/publication-journal.ts	44	0
src/core/engine-sql/purge-receipt.ts	71	0
src/core/engine-sql/purge-stores.ts	90	0
src/core/engine-sql/rename-alias-rows.ts	47	0
src/core/engine-sql/segmented-mirror-effects.ts	58	0
src/core/engine-sql/segmented-purge-writes.ts	50	0
src/core/engine-sql/sync-admission.ts	34	0
src/core/engine-sql/sync-hold-op.ts	3	0
src/core/engine-sql/sync-hold-reads.ts	61	0
src/core/engine-sql/sync-hold-store.ts	206	0
src/core/engine-sql/sync-run-reads.ts	44	0
src/core/engine-sql/topology-store.ts	438	0
src/core/engine-sql/transaction-settings.ts	31	0
src/core/engine-sql/trust-withdrawals.ts	154	0
src/core/engine-sql/version-reasons.ts	85	0
src/core/engine-sql/write-guards.ts	117	0
src/core/engine-sql/writer-release.ts	184	0
src/core/error-registry.ts	2	0
src/core/facts/insert-guard-schema.ts	6	0
src/core/facts/purge-schema.ts	3	0
src/core/facts/purge.ts	57	0
src/core/facts/withdrawal-schema.ts	60	0
src/core/facts/withdrawal-statements.ts	43	0
src/core/fence-repair/census-store.ts	17	0
src/core/fence-repair/census.ts	10	0
src/core/fence-repair/uncommitted-op.ts	7	0
src/core/guard-ledger-checks.ts	20	0
src/core/op-checkpoint-purge-sql.ts	60	0
src/core/ops/links.ts	5	0
src/core/page-body/segment-derive.ts	31	0
src/core/page-embedding-budget.ts	5	0
src/core/people/purge.ts	9	0
src/core/persistence/capability-retry.ts	50	0
src/core/persistence/change-reason.ts	12	0
src/core/persistence/checkpoint-validation-sql.ts	56	0
src/core/persistence/checkpoint-validation.ts	12	0
src/core/persistence/consumer-lane.ts	12	0
src/core/persistence/consumer.ts	65	0
src/core/persistence/context.ts	19	0
src/core/persistence/coordinator.ts	54	0
src/core/persistence/core-guard.ts	5	0
src/core/persistence/git-durability-policy.ts	12	0
src/core/persistence/group-publish.ts	72	0
src/core/persistence/housekeeping-turn.ts	9	0
src/core/persistence/intent-redaction.ts	23	0
src/core/persistence/journal.ts	130	0
src/core/persistence/ownership.ts	50	0
src/core/persistence/protocol.ts	15	0
src/core/persistence/public-category.ts	2	0
src/core/persistence/publication-failure.ts	21	0
src/core/persistence/rebuildable-cache.ts	8	0
src/core/persistence/reconcile-prepare.ts	1	0
src/core/persistence/refresh-retry-hint.ts	5	0
src/core/persistence/schema.ts	12	0
src/core/persistence/supersession-sql.ts	68	0
src/core/persistence/switches.ts	2	0
src/core/persistence/sync-admission-sql.ts	31	0
src/core/persistence/sync-admission.ts	11	0
src/core/persistence/sync-holds-carried.ts	4	0
src/core/persistence/sync-holds.ts	131	0
src/core/persistence/sync-pass-batch.ts	5	0
src/core/persistence/sync-pass-pages-sql.ts	52	0
src/core/persistence/sync-pass-row.ts	16	0
src/core/persistence/sync-prepare.ts	41	0
src/core/persistence/sync-run-sql.ts	41	0
src/core/persistence/terminal-classify.ts	23	0
src/core/persistence/terminal-constants.ts	31	0
src/core/persistence/topology-receipts.ts	27	0
src/core/persistence/topology-recovery.ts	28	0
src/core/persistence/topology-stop.ts	65	0
src/core/persistence/transient-retry.ts	4	0
src/core/rust-engine/errors.ts	90	0
src/core/rust-engine/seeded-store.ts	24	0
src/core/rust-engine/store-codec.ts	96	0
src/core/rust-engine/store-members/common.ts	34	0
src/core/rust-engine/store-members/fact-codec.ts	12	0
src/core/rust-engine/store-members/facts.ts	103	0
src/core/rust-engine/store-members/git-durability.ts	41	0
src/core/rust-engine/store-members/group-publish-store.ts	57	0
src/core/rust-engine/store-members/managed-hold.ts	32	0
src/core/rust-engine/store-members/managed-sync-store.ts	39	0
src/core/rust-engine/store-members/persistence-upkeep.ts	43	0
src/core/rust-engine/store-members/persistence.ts	426	0
src/core/rust-engine/store-members/purge-absent-stores.ts	31	0
src/core/rust-engine/store-members/wanted-links.ts	28	0
src/core/rust-engine/store-members/write-context.ts	46	0
src/core/rust-engine/store-members/write-scope.ts	18	0
src/core/rust-engine/store-members/writer-release.ts	76	0
src/core/rust-engine/store.ts	83	0
src/core/schema-migrations/v350-byte-order-slug-indexes.ts	33	0
src/core/schema-migrations/v351-projection-jobs-byte-order-index.ts	31	0
src/core/schema-migrations/v352-pages-projection-waiting-haystack-trgm.ts	41	0
src/core/schema-migrations/v353-fact-fingerprint-v3.ts	106	0
src/core/schema-migrations/v354-repair-needs-rederive-source-id.ts	18	0
src/core/search/exact-scan.ts	6	0
src/core/search/long-page-sizes.ts	25	0
src/core/search/page-type-probe.ts	26	0
src/core/search/private-visibility.ts	34	0
src/core/search/relational-chain.ts	2	0
src/core/shared-skills/model.ts	9	0
src/core/shared-skills/rust-publication.ts	81	0
src/core/sql-binds.ts	21	0
src/core/sync-config-keys.ts	1	0
src/core/trust/channel.ts	6	0
src/core/wanted-links-store.ts	12	0
src/shadow/write-capture.ts	48	0
test/belief-ledger-fingerprint-v3.test.ts	0	192
test/engine-parity/rust-refusals.ts	0	112
```

Hub units: src/core/engine-members/doctor.ts (15); src/core/engine-members/facts-statements.ts (45); src/core/engine-members/governance.ts (1); src/core/engine-members/ledgers.ts (20); src/core/engine-members/list-reads.ts (3); src/core/engine-members/persistence.ts (80); src/core/engine-members/read-statements.ts (8); src/core/engine-sql/access-setup.ts (2); src/core/engine-sql/facts-cycle.ts (12); src/core/engine-sql/fence-repair-records.ts (7); src/core/engine-sql/generation-repair.ts (30); src/core/engine-sql/persistence-claims.ts (104); src/core/engine-sql/persistence-idle-probe.ts (24); src/core/engine-sql/sources.ts (35); src/core/engine-sql/take-proposals.ts (2); src/core/engine-sql/takes.ts (1); src/core/engine-sql/timeline.ts (2); src/core/engine-sql/trust-write-gate.ts (1); src/core/engine-sql/wanted-links.ts (3); src/core/engine-sql/write-misc.ts (6); src/core/engine.ts (38); src/core/error-registry.ts (2); src/core/pglite-engine.ts (191); src/core/pglite-fresh-schema.generated.ts (2); src/core/pglite-schema.generated.ts (1); src/core/postgres-engine.ts (199); src/core/rust-engine.ts (6); src/core/rust-engine/member-access.ts (220); src/core/rust-engine/members.ts (11); src/core/rust-engine/members/access.ts (1); src/core/rust-engine/members/content.ts (8); src/core/rust-engine/members/doctor.ts (14); src/core/rust-engine/members/facts.ts (47); src/core/rust-engine/members/foundation.ts (6); src/core/rust-engine/members/ledgers.ts (21); src/core/rust-engine/members/pages.ts (32); src/core/rust-engine/members/persistence.ts (71); src/core/rust-engine/owner-ipc/confirming-reads.ts (4); src/core/rust-engine/owner-ipc/routes.ts (3); src/core/rust-engine/owner-ipc/typed-member-classes.ts (198); src/core/rust-engine/store-members/belief-ledger.ts (6); src/core/rust-engine/store-members/belief-purge-ledger.ts (15); src/core/rust-engine/store-members/belief-purge.ts (3); src/core/rust-engine/store-members/checkpoint-validation.ts (6); src/core/rust-engine/store-members/cli-reads-export.ts (2); src/core/rust-engine/store-members/cli-reads-import.ts (1); src/core/rust-engine/store-members/cli-reads-ops.ts (2); src/core/rust-engine/store-members/cli-sources.ts (4); src/core/rust-engine/store-members/config.ts (1); src/core/rust-engine/store-members/derived-generations.ts (4); src/core/rust-engine/store-members/doctor-checkpoints.ts (4); src/core/rust-engine/store-members/doctor-derived.ts (13); src/core/rust-engine/store-members/doctor-persistence.ts (3); src/core/rust-engine/store-members/effect-worker.ts (2); src/core/rust-engine/store-members/fact-visibility.ts (8); src/core/rust-engine/store-members/facts-cycle.ts (3); src/core/rust-engine/store-members/facts-purge.ts (21); src/core/rust-engine/store-members/facts-remember.ts (3); src/core/rust-engine/store-members/facts-write-path.ts (3); src/core/rust-engine/store-members/fence-census.ts (11); src/core/rust-engine/store-members/fence-holds.ts (2); src/core/rust-engine/store-members/fence-repair-records.ts (8); src/core/rust-engine/store-members/git-holds.ts (1); src/core/rust-engine/store-members/housekeeping.ts (4); src/core/rust-engine/store-members/index.ts (41); src/core/rust-engine/store-members/jobs-oauth-clients.ts (1); src/core/rust-engine/store-members/list-reads.ts (3); src/core/rust-engine/store-members/memory-mutation-reads.ts (2); src/core/rust-engine/store-members/op-checkpoint.ts (3); src/core/rust-engine/store-members/owner-scans.ts (3); src/core/rust-engine/store-members/page-purge-journal.ts (7); src/core/rust-engine/store-members/page-purge-scrubs.ts (4); src/core/rust-engine/store-members/page-visibility.ts (5); src/core/rust-engine/store-members/persistence-admission.ts (5); src/core/rust-engine/store-members/private-provenance.ts (37); src/core/rust-engine/store-members/purge-plan.ts (8); src/core/rust-engine/store-members/purge-receipt.ts (10); src/core/rust-engine/store-members/sources.ts (1); src/core/rust-engine/store-members/sync-hold-store.ts (38); src/core/rust-engine/store-members/sync-run-reads.ts (3); src/core/rust-engine/store-members/takes-reads.ts (1); src/core/rust-engine/store-members/topology-store.ts (3); src/core/rust-engine/store-members/transactions.ts (10); src/core/rust-engine/store-members/trust-withdrawals.ts (2); src/core/rust-engine/store-members/versions.ts (4); src/core/rust-engine/store-members/write-guards.ts (2); src/core/rust-engine/store-members/write-misc.ts (3); src/core/schema-migrations/latest.generated.ts (1); src/core/schema-migrations/registry.generated.ts (5); src/shadow/write-map.ts (85); test/decide-read-request-abort.test.ts (1); test/engine-parity/coverage.ts (198); test/engine-parity/harness.ts (3); test/engine-surface-coverage.test.ts (189); test/eval-contradictions/no-valid-until-write.test.ts (1); test/guard-ledgers-fail-closed-7632.test.ts (3); test/helpers/config-reader-registry.ts (2); test/helpers/postgres-engine-sql-cases.ts (263); test/page-row-deleters-guard-6712.test.ts (3); test/persistence-true-up-sites.test.ts (2); test/refresh-barrier-state-audit.test.ts (34); test/remote-read-floor.test.ts (10); test/shadow-follow-producer.test.ts (1); test/sync-holds-store.test.ts (1)

### 5.1b: Rust engine shared members and hub entries (5.1 part 2 of 9)

Depends on: 5.1a. Files 0, hub units 0, A1 0, test lines 0.


### 5.1c: Rust engine access, grants, OAuth, secret store and private pages (5.1 part 3 of 9)

Depends on: 5.1b. Files 38, hub units 16, A1 230, test lines 522.

```
src/core/engine-sql/access-policy.ts	230	0
test/alias-source-cascade-5094.test.ts	0	3
test/backup-rust-preflight.test.ts	0	1
test/belief-ledger-purge-review.test.ts	0	7
test/fix-wave-4-integration.test.ts	0	5
test/fix-wave-4-journeys.test.ts	0	3
test/fixtures/goldens/catalog/pglite-engine-init-default.json	0	13
test/fixtures/goldens/catalog/pglite-engine-init-fts-portuguese.json	0	13
test/fixtures/goldens/catalog/pglite-engine-init-high-dims.json	0	13
test/fixtures/goldens/catalog/pglite-schema-blob-default.json	0	1
test/fixtures/goldens/catalog/pglite-schema-blob-fts-portuguese.json	0	1
test/fixtures/goldens/catalog/pglite-schema-blob-high-dims.json	0	1
test/fixtures/goldens/catalog/postgres-engine-init-default.json	0	13
test/fixtures/goldens/catalog/postgres-engine-init-fts-portuguese.json	0	13
test/fixtures/goldens/catalog/postgres-engine-init-high-dims.json	0	13
test/fixtures/goldens/pglite-upgrade-replay/catalog-after-boot.json	0	13
test/helpers/managed-atom-regressions.ts	0	17
test/managed-sync-page-fault-holds.test.ts	0	9
test/migrate-search-path-best-effort.serial.test.ts	0	5
test/migration-persistence-foreground-committed-index.test.ts	0	7
test/migrations-golden.test.ts	0	11
test/owner-widening-census-gst3058.test.ts	0	3
test/page-purge-journal-timeout-6511.test.ts	0	4
test/persistence-consumer-idle.test.ts	0	21
test/persistence-diagnostics.test.ts	0	12
test/persistence-import-batch.test.ts	0	14
test/persistence-maintenance-yield.test.ts	0	3
test/persistence-publication-deadline.test.ts	0	7
test/persistence-receipt-operations.test.ts	0	21
test/persistence-reconcile.test.ts	0	7
test/persistence-recovery-scan-payload-10083.test.ts	0	19
test/persistence-request-indexes.test.ts	0	2
test/persistence-sync-checkpoint-validation.test.ts	0	96
test/persistence-sync-holds.test.ts	0	42
test/persistence-topology-recovery.test.ts	0	5
test/sync-fence-trend-prefix-9646.test.ts	0	3
test/sync-fenced-slices-gbra133.test.ts	0	7
test/sync-provenance-writers-8089.test.ts	0	6
```

Hub units: src/core/pglite-engine.ts (2); src/shadow/write-map.ts (1); test/engine-parity/takes.test.ts (4); test/engine-surface-coverage.test.ts (2); test/engine-swap-cli.test.ts (1); test/persistence-consumer-scheduling.test.ts (1); test/shadow-follow-seal.test.ts (4); test/write-attribution-legacy.test.ts (1)

### 5.1d: Rust engine page, list, chunk and segmented-write members (5.1 part 4 of 9)

Depends on: 5.1c. Files 37, hub units 404, A1 7439, test lines 113.

```
src/core/engine-sql/access-control.ts	144	0
src/core/engine-sql/access-credentials.ts	611	0
src/core/engine-sql/access-grants.ts	76	0
src/core/engine-sql/access-members.ts	210	0
src/core/engine-sql/client-grants.ts	216	0
src/core/engine-sql/connector-attempts.ts	32	0
src/core/engine-sql/doctor-acc.ts	554	0
src/core/engine-sql/fact-relink-writes.ts	88	0
src/core/engine-sql/facts-repair.ts	659	0
src/core/engine-sql/fence-projection.ts	122	0
src/core/engine-sql/handover-reads.ts	76	0
src/core/engine-sql/jobs-queue.ts	937	0
src/core/engine-sql/jobs-wake.ts	455	0
src/core/engine-sql/jobs.ts	611	0
src/core/engine-sql/label-door.ts	87	0
src/core/engine-sql/oauth-revocation.ts	79	0
src/core/engine-sql/ontology-repair.ts	120	0
src/core/engine-sql/page-purge-sweep.ts	130	0
src/core/engine-sql/page-spend.ts	22	0
src/core/engine-sql/repair-plan-scans.ts	325	0
src/core/engine-sql/retrieval-feedback.ts	198	0
src/core/engine-sql/row-tier.ts	62	0
src/core/engine-sql/telemetry.ts	369	0
src/core/engine-sql/timeline-repair-reads.ts	117	0
src/core/engine-sql/trust-fence.ts	212	0
src/core/engine-sql/unwithdrawn-restore.ts	22	0
src/core/facts/ontology-rekey.ts	11	0
src/core/facts/owner-relink.ts	1	0
src/core/generations/adapters/fact-rows.ts	10	0
src/core/grants/model.ts	26	0
src/core/page-state/rename-alias.ts	17	0
src/core/persistence/retention-purge-sql.ts	98	0
src/core/persistence/sync-status-sql.ts	60	0
src/core/repair/dependents-sql.ts	92	0
src/core/rust-engine/store-members/aliases.ts	50	0
src/core/rust-engine/store-members/constraint-errors.ts	35	0
test/schema-error-write-paths.test.ts	0	10
```

Hub units: src/core/engine-members/doctor.ts (3); src/core/engine-members/facts-statements.ts (2); src/core/engine-members/fence-projection.ts (1); src/core/engine-members/governance.ts (2); src/core/engine-members/handover-reads.ts (1); src/core/engine-members/ledgers.ts (5); src/core/engine-members/persistence.ts (2); src/core/engine-members/read-statements.ts (4); src/core/engine-sql/access-setup.ts (1); src/core/engine-sql/entity-reads.ts (14); src/core/engine-sql/source-archive.ts (13); src/core/engine-sql/sources.ts (6); src/core/engine.ts (10); src/core/pglite-engine.ts (28); src/core/postgres-engine.ts (30); src/core/rust-engine/member-access.ts (26); src/core/rust-engine/members.ts (2); src/core/rust-engine/members/access.ts (2); src/core/rust-engine/members/doctor.ts (3); src/core/rust-engine/members/facts.ts (8); src/core/rust-engine/members/jobs.ts (4); src/core/rust-engine/members/pages.ts (5); src/core/rust-engine/members/persistence.ts (1); src/core/rust-engine/members/records.ts (3); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (25); src/core/rust-engine/store-members/access-grants.ts (1); src/core/rust-engine/store-members/access-members.ts (13); src/core/rust-engine/store-members/access-policy.ts (1); src/core/rust-engine/store-members/cli-entities.ts (3); src/core/rust-engine/store-members/cli-reads-export.ts (1); src/core/rust-engine/store-members/connect-gate.ts (1); src/core/rust-engine/store-members/doctor-acc.ts (4); src/core/rust-engine/store-members/doctor-join.ts (2); src/core/rust-engine/store-members/doctor-sources.ts (9); src/core/rust-engine/store-members/fact-pool.ts (2); src/core/rust-engine/store-members/facts-trust.ts (3); src/core/rust-engine/store-members/fence-projection.ts (1); src/core/rust-engine/store-members/index.ts (9); src/core/rust-engine/store-members/jobs-access-tokens.ts (1); src/core/rust-engine/store-members/jobs-client-grants.ts (2); src/core/rust-engine/store-members/jobs-wake.ts (1); src/core/rust-engine/store-members/link-temporal.ts (1); src/core/rust-engine/store-members/ontology-repair.ts (25); src/core/rust-engine/store-members/page-purge-sweep.ts (2); src/core/rust-engine/store-members/retrieval-feedback.ts (3); src/core/rust-engine/store-members/shared-skill-members.ts (4); src/core/rust-engine/store-members/source-archive.ts (1); src/core/rust-engine/store-members/telemetry.ts (4); src/core/rust-engine/store-members/timeline-repair-reads.ts (2); src/core/rust-engine/store-members/trust-withdrawals.ts (2); src/shadow/write-map.ts (10); test/engine-parity/coverage.ts (26); test/engine-surface-coverage.test.ts (28); test/helpers/postgres-engine-sql-cases.ts (39); test/remote-read-floor.test.ts (1)

### 5.1e: Rust engine page, list, chunk and segmented-write members (5.1 part 5 of 9)

Depends on: 5.1d. Files 26, hub units 771, A1 3085, test lines 182.

```
src/core/engine-sql/doctor-sources.ts	35	0
src/core/engine-sql/jobs-spend.ts	231	0
src/core/engine-sql/link-reads.ts	312	0
src/core/engine-sql/oauth-clients.ts	205	0
src/core/engine-sql/origin-holds.ts	77	0
src/core/engine-sql/pages.ts	87	0
src/core/engine-sql/purge-slug-stores.ts	99	0
src/core/engine-sql/read-shared-sources.ts	34	0
src/core/engine-sql/retention-purge.ts	136	0
src/core/engine-sql/segmented-writes.ts	355	0
src/core/engine-sql/source-cr-mode.ts	20	0
src/core/engine-sql/timeline.ts	50	0
src/core/engine-sql/writer-admin.ts	0	0
src/core/feedback/store.ts	24	0
src/core/mentions/siblings.ts	17	0
src/core/page-body/limits.ts	6	0
src/core/page-state/credential-reseal-hold.ts	16	0
src/core/persistence/admin-lock.ts	38	0
src/core/persistence/connector-state.ts	11	0
src/core/persistence/purge-name-stores.ts	2	0
src/core/persistence/purge-slug-stores.ts	14	0
src/core/persistence/source-lifecycle.ts	45	0
src/core/rust-engine/snapshot-overlay.ts	98	0
src/core/rust-engine/store-members/page-spend.ts	21	0
src/core/search/entity-facts.ts	10	0
src/core/source-rows.ts	27	0
```

Hub units: src/core/engine-members/doctor.ts (2); src/core/engine-members/facts-statements.ts (6); src/core/engine-members/fence-projection.ts (1); src/core/engine-members/governance.ts (2); src/core/engine-members/handover-reads.ts (2); src/core/engine-members/jobs.ts (3); src/core/engine-members/ledgers.ts (22); src/core/engine-members/read-statements.ts (3); src/core/engine-sql/access-setup.ts (9); src/core/engine-sql/entity-reads.ts (6); src/core/engine-sql/facts-cycle.ts (173); src/core/engine-sql/sources.ts (4); src/core/engine.ts (12); src/core/pglite-engine.ts (51); src/core/postgres-engine.ts (55); src/core/rust-engine/member-access.ts (31); src/core/rust-engine/members.ts (1); src/core/rust-engine/members/access.ts (5); src/core/rust-engine/members/content.ts (4); src/core/rust-engine/members/doctor.ts (2); src/core/rust-engine/members/facts.ts (8); src/core/rust-engine/members/jobs.ts (21); src/core/rust-engine/members/ledgers.ts (4); src/core/rust-engine/members/pages.ts (5); src/core/rust-engine/members/persistence.ts (2); src/core/rust-engine/members/records.ts (1); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (52); src/core/rust-engine/store-members/access-grants.ts (1); src/core/rust-engine/store-members/access-members.ts (3); src/core/rust-engine/store-members/access-policy.ts (1); src/core/rust-engine/store-members/access-setup.ts (4); src/core/rust-engine/store-members/cli-sources.ts (2); src/core/rust-engine/store-members/doctor-join.ts (2); src/core/rust-engine/store-members/doctor-sources.ts (1); src/core/rust-engine/store-members/facts-recall.ts (7); src/core/rust-engine/store-members/facts-trust.ts (5); src/core/rust-engine/store-members/fence-projection.ts (3); src/core/rust-engine/store-members/handover-reads.ts (2); src/core/rust-engine/store-members/index.ts (11); src/core/rust-engine/store-members/jobs-access-tokens.ts (6); src/core/rust-engine/store-members/jobs-client-grants.ts (6); src/core/rust-engine/store-members/jobs-oauth-clients.ts (2); src/core/rust-engine/store-members/jobs-oauth-revocation.ts (5); src/core/rust-engine/store-members/jobs-wake.ts (8); src/core/rust-engine/store-members/link-queries.ts (1); src/core/rust-engine/store-members/link-temporal.ts (2); src/core/rust-engine/store-members/list-reads.ts (1); src/core/rust-engine/store-members/page-purge-holds.ts (2); src/core/rust-engine/store-members/page-purge-sweep.ts (3); src/core/rust-engine/store-members/repair-plan-scans.ts (1); src/core/rust-engine/store-members/retention-purge.ts (1); src/core/rust-engine/store-members/shared-skill-members.ts (1); src/core/rust-engine/store-members/source-archive.ts (2); src/core/rust-engine/store-members/sync-hold-store.ts (1); src/core/rust-engine/store-members/takes-reads.ts (1); src/core/rust-engine/store-members/telemetry.ts (1); src/core/rust-engine/store-members/timeline-repair-reads.ts (1); src/core/rust-engine/store-members/trust-fence.ts (1); src/shadow/write-map.ts (18); test/e2e/persistence-writer-admin-lock.test.ts (1); test/engine-parity/coverage.ts (58); test/engine-surface-coverage.test.ts (51); test/helpers/postgres-engine-sql-cases.ts (66); test/purge-scrub-followups-9068.test.ts (1)

### 5.1f: Rust engine access, grants, OAuth, secret store and private pages (5.1 part 6 of 9)

Depends on: 5.1e. Files 27, hub units 983, A1 3793, test lines 271.

```
rust/crates/gbrain-store/src/facts/quote.rs	63	0
src/core/access/member-sources.ts	12	0
src/core/engine-sql/access-tokens.ts	116	0
src/core/engine-sql/concept-rebuild.ts	195	0
src/core/engine-sql/facts-recall.ts	224	0
src/core/engine-sql/file-claims.ts	54	0
src/core/engine-sql/health.ts	56	0
src/core/engine-sql/mention-pass.ts	278	0
src/core/engine-sql/page-body.ts	3	0
src/core/engine-sql/page-mutation-reads.ts	103	0
src/core/engine-sql/persistence-effect-scans.ts	101	0
src/core/engine-sql/persistence-embedding-noop-settle.ts	110	0
src/core/engine-sql/projection-rebuild.ts	261	0
src/core/engine-sql/repair-page-scans.ts	263	0
src/core/engine-sql/shared-skill-members.ts	271	0
src/core/engine-sql/writer-status.ts	111	0
src/core/grants/register-grant.ts	39	0
src/core/grants/service.ts	103	0
src/core/oauth-grants.ts	115	0
src/core/page-embedding-lease.ts	5	0
src/core/rust-engine/store-members/coverage-pattern.ts	18	0
src/core/rust-engine/store-members/pages.ts	130	0
src/core/rust-engine/store-members/timeline-queries.ts	129	0
src/core/search/fact-relevance.ts	38	0
src/core/search/saved-facts-match.ts	17	0
src/core/source-delete.ts	9	0
src/core/sql-query.ts	9	0
```

Hub units: src/core/engine-members/facts-statements.ts (11); src/core/engine-members/fence-projection.ts (14); src/core/engine-members/jobs.ts (7); src/core/engine-members/ledgers.ts (33); src/core/engine-members/list-reads.ts (1); src/core/engine-members/read-statements.ts (9); src/core/engine-members/segmented-writes.ts (1); src/core/engine-sql/entity-reads.ts (11); src/core/engine-sql/persistence-claims.ts (3); src/core/engine-sql/sources.ts (17); src/core/engine-sql/take-proposals.ts (2); src/core/engine.ts (14); src/core/pglite-engine.ts (84); src/core/postgres-engine.ts (85); src/core/rust-engine/member-access.ts (69); src/core/rust-engine/members.ts (3); src/core/rust-engine/members/access.ts (18); src/core/rust-engine/members/content.ts (4); src/core/rust-engine/members/facts.ts (21); src/core/rust-engine/members/jobs.ts (22); src/core/rust-engine/members/ledgers.ts (11); src/core/rust-engine/members/pages.ts (8); src/core/rust-engine/members/persistence.ts (1); src/core/rust-engine/members/records.ts (1); src/core/rust-engine/owner-ipc/confirming-reads.ts (3); src/core/rust-engine/owner-ipc/typed-member-classes.ts (85); src/core/rust-engine/store-members/access-grants.ts (1); src/core/rust-engine/store-members/access-members.ts (1); src/core/rust-engine/store-members/access-policy.ts (16); src/core/rust-engine/store-members/access-setup.ts (2); src/core/rust-engine/store-members/cli-entities.ts (1); src/core/rust-engine/store-members/cli-reads-export.ts (2); src/core/rust-engine/store-members/cli-reads-import.ts (1); src/core/rust-engine/store-members/cli-sources.ts (1); src/core/rust-engine/store-members/doctor-derived.ts (1); src/core/rust-engine/store-members/doctor-sources.ts (10); src/core/rust-engine/store-members/facts-purge.ts (1); src/core/rust-engine/store-members/facts-recall.ts (7); src/core/rust-engine/store-members/fence-projection.ts (14); src/core/rust-engine/store-members/index.ts (3); src/core/rust-engine/store-members/jobs-access-tokens.ts (9); src/core/rust-engine/store-members/jobs-client-grants.ts (2); src/core/rust-engine/store-members/jobs-oauth-clients.ts (3); src/core/rust-engine/store-members/jobs-wake.ts (7); src/core/rust-engine/store-members/label-door.ts (2); src/core/rust-engine/store-members/list-reads.ts (1); src/core/rust-engine/store-members/mention-pass.ts (2); src/core/rust-engine/store-members/page-mutation-reads.ts (1); src/core/rust-engine/store-members/page-purge-holds.ts (1); src/core/rust-engine/store-members/page-purge.ts (1); src/core/rust-engine/store-members/projection-rebuild.ts (1); src/core/rust-engine/store-members/repair-plan-scans.ts (1); src/core/rust-engine/store-members/retention-purge.ts (1); src/core/rust-engine/store-members/segmented-writes.ts (1); src/core/rust-engine/store-members/shared-skill-members.ts (1); src/core/rust-engine/store-members/take-proposals.ts (1); src/core/rust-engine/store-members/takes-reads.ts (5); src/core/rust-engine/store-members/takes.ts (1); src/core/rust-engine/store-members/telemetry.ts (1); src/core/rust-engine/store-members/timeline-repair-reads.ts (2); src/core/rust-engine/store-members/trust-fence.ts (2); src/core/rust-engine/store-members/write-guards.ts (1); src/core/rust-engine/store-members/writer-status.ts (1); src/shadow/write-map.ts (61); test/engine-parity/coverage.ts (83); test/engine-surface-coverage.test.ts (82); test/helpers/postgres-engine-sql-cases.ts (106); test/remote-read-floor.test.ts (4)

### 5.1g: Rust engine access, grants, OAuth, secret store and private pages (5.1 part 7 of 9)

Depends on: 5.1f. Files 64, hub units 1624, A1 5555, test lines 463.

```
rust/crates/gbrain-napi/src/families/facts_trust.rs	13	0
scripts/persistence/ops.ts	1	0
src/commands/agent-register.ts	46	0
src/commands/auth-read-shared.ts	2	0
src/commands/auth.ts	71	0
src/commands/doctor/missing-brain.ts	59	0
src/commands/serve-http-api-keys.ts	7	0
src/commands/serve-http-registration.ts	12	0
src/commands/sources-harden.ts	33	0
src/commands/sources.ts	61	0
src/core/access/members.ts	38	0
src/core/access/policy.ts	50	0
src/core/access/serves.ts	4	0
src/core/access/token-binding.ts	4	0
src/core/access/token-member-status.ts	3	0
src/core/bootstrap/harness.ts	1	0
src/core/connectors/item-holds-store.ts	39	0
src/core/cycle/extract-takes.ts	19	0
src/core/engine-sql/access-read-log.ts	86	0
src/core/engine-sql/chunk-reads.ts	366	0
src/core/engine-sql/embed-stale-work.ts	242	0
src/core/engine-sql/embedding-catalog.ts	283	0
src/core/engine-sql/generation-ledger.ts	58	0
src/core/engine-sql/git-effects.ts	81	0
src/core/engine-sql/graduation-catalog.ts	57	0
src/core/engine-sql/notifier.ts	339	0
src/core/engine-sql/refresh-store.ts	216	0
src/core/engine-sql/remote-links.ts	12	0
src/core/engine-sql/retrieval-coverage.ts	213	0
src/core/engine-sql/schema-detect.ts	92	0
src/core/engine-sql/spend-log.ts	319	0
src/core/engine-sql/sync-dispatch.ts	32	0
src/core/engine-sql/takes-reads.ts	336	0
src/core/engine-sql/withdrawal-discovery.ts	45	0
src/core/facts/derivation-inputs.ts	21	0
src/core/facts/question-recall.ts	1	0
src/core/grants/legacy-token.ts	32	0
src/core/grants/read-shared.ts	42	0
src/core/grants/rescope.ts	16	0
src/core/grants/shared-exposure.ts	20	0
src/core/household/placement.ts	2	0
src/core/household/team.ts	1	0
src/core/oauth-provider.ts	182	0
src/core/page-body/body-tiling.ts	10	0
src/core/page-body/segment-blocks.ts	3	0
src/core/page-body/segmented-embedding.ts	16	0
src/core/page-body/tail-digest.ts	3	0
src/core/persistence/canonical-projections.ts	25	0
src/core/persistence/connector-status.ts	26	0
src/core/rust-engine/owned-brains.ts	38	0
src/core/rust-engine/store-members/catalog.ts	97	0
src/core/rust-engine/store-members/coverage-scope.ts	16	0
src/core/rust-engine/store-members/persistence-identity.ts	4	0
src/core/rust-engine/store-members/remote-floor.ts	33	0
src/core/rust-engine/store-members/source-cr-mode.ts	10	0
src/core/search/projection-readiness.ts	29	0
src/core/search/retrieval-coverage.ts	22	0
src/core/search/safe-chunks.ts	12	0
src/core/timeline-extract.ts	12	0
src/core/token-mint.ts	14	0
src/core/trust/fence-guard.ts	21	0
src/core/wakeshift/drain.ts	34	0
src/core/wakeshift/forget.ts	24	0
src/mcp/http-transport.ts	9	0
```

Hub units: src/core/engine-members/doctor.ts (2); src/core/engine-members/embed-stale.ts (1); src/core/engine-members/facts-statements.ts (41); src/core/engine-members/governance.ts (1); src/core/engine-members/handover-reads.ts (6); src/core/engine-members/jobs.ts (5); src/core/engine-members/ledgers.ts (13); src/core/engine-members/mentions.ts (1); src/core/engine-members/persistence.ts (9); src/core/engine-members/read-statements.ts (6); src/core/engine-members/segmented-writes.ts (15); src/core/engine-sql/access-setup.ts (12); src/core/engine-sql/entity-reads.ts (86); src/core/engine-sql/persistence-claims.ts (4); src/core/engine-sql/sources.ts (16); src/core/engine-sql/write-misc.ts (3); src/core/engine.ts (38); src/core/pglite-engine.ts (133); src/core/postgres-engine.ts (134); src/core/rust-engine/member-access.ts (118); src/core/rust-engine/members.ts (1); src/core/rust-engine/members/access.ts (23); src/core/rust-engine/members/content.ts (21); src/core/rust-engine/members/cycle.ts (4); src/core/rust-engine/members/doctor.ts (2); src/core/rust-engine/members/facts.ts (39); src/core/rust-engine/members/jobs.ts (12); src/core/rust-engine/members/ledgers.ts (2); src/core/rust-engine/members/pages.ts (17); src/core/rust-engine/members/persistence.ts (13); src/core/rust-engine/members/records.ts (1); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/routes.ts (5); src/core/rust-engine/owner-ipc/typed-member-classes.ts (134); src/core/rust-engine/store-members/access-grants.ts (1); src/core/rust-engine/store-members/access-members.ts (12); src/core/rust-engine/store-members/cli-entities.ts (1); src/core/rust-engine/store-members/concept-rebuild.ts (1); src/core/rust-engine/store-members/doctor-acc.ts (1); src/core/rust-engine/store-members/doctor-checkpoints.ts (1); src/core/rust-engine/store-members/doctor-derived.ts (1); src/core/rust-engine/store-members/doctor-facts-trust.ts (1); src/core/rust-engine/store-members/doctor-sources.ts (24); src/core/rust-engine/store-members/dream-config.ts (3); src/core/rust-engine/store-members/dream-cycle.ts (1); src/core/rust-engine/store-members/effect-scans.ts (1); src/core/rust-engine/store-members/effect-worker.ts (1); src/core/rust-engine/store-members/embed-stale-work.ts (2); src/core/rust-engine/store-members/embedding-catalog.ts (2); src/core/rust-engine/store-members/facts-cycle.ts (1); src/core/rust-engine/store-members/facts-purge.ts (2); src/core/rust-engine/store-members/facts-repair.ts (2); src/core/rust-engine/store-members/file-claims.ts (2); src/core/rust-engine/store-members/handover-reads.ts (6); src/core/rust-engine/store-members/housekeeping.ts (4); src/core/rust-engine/store-members/index.ts (20); src/core/rust-engine/store-members/jobs-access-tokens.ts (8); src/core/rust-engine/store-members/jobs-client-grants.ts (1); src/core/rust-engine/store-members/jobs-oauth-clients.ts (4); src/core/rust-engine/store-members/jobs-wake.ts (2); src/core/rust-engine/store-members/label-door.ts (2); src/core/rust-engine/store-members/link-temporal.ts (6); src/core/rust-engine/store-members/memory-mutation-reads.ts (1); src/core/rust-engine/store-members/mention-pass.ts (1); src/core/rust-engine/store-members/noop-settle.ts (3); src/core/rust-engine/store-members/notifier.ts (1); src/core/rust-engine/store-members/owner-scans.ts (1); src/core/rust-engine/store-members/page-mutation-reads.ts (1); src/core/rust-engine/store-members/page-purge-holds.ts (3); src/core/rust-engine/store-members/page-purge-sweep.ts (9); src/core/rust-engine/store-members/page-purge.ts (12); src/core/rust-engine/store-members/private-provenance.ts (3); src/core/rust-engine/store-members/projection-rebuild.ts (1); src/core/rust-engine/store-members/purge-effects.ts (2); src/core/rust-engine/store-members/repair-page-scans.ts (2); src/core/rust-engine/store-members/retention-purge.ts (10); src/core/rust-engine/store-members/segmented-writes.ts (16); src/core/rust-engine/store-members/shared-skill-members.ts (1); src/core/rust-engine/store-members/sources.ts (1); src/core/rust-engine/store-members/stats.ts (1); src/core/rust-engine/store-members/trust-fence.ts (1); src/core/rust-engine/store-members/write-guards.ts (1); src/core/rust-engine/store-members/write-misc.ts (6); src/core/rust-engine/store-members/writer-status.ts (2); src/shadow/write-map.ts (58); test/agent-register.test.ts (1); test/auth-list-member-status-gbra593.test.ts (1); test/decide-read-request-abort.test.ts (2); test/e2e/auth-permissions.test.ts (1); test/engine-parity/coverage.ts (139); test/engine-surface-coverage.test.ts (132); test/helpers/postgres-engine-sql-cases.ts (170); test/refresh-barrier-state-audit.test.ts (3); test/token-mint.test.ts (2); test/wakeshift-pr2.serial.test.ts (4)

### 5.1h: Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (5.1 part 8 of 9)

Depends on: 5.1g. Files 55, hub units 1974, A1 4834, test lines 499.

```
src/commands/init-env-keys.ts	40	0
src/commands/serve-http-access.ts	4	0
src/core/access/actor.ts	19	0
src/core/access/handover.ts	35	0
src/core/access/labelled-only.ts	10	0
src/core/config-db-merge.ts	22	0
src/core/config-snapshot.ts	6	0
src/core/embedding-dim-check.ts	34	0
src/core/embedding-readiness.ts	26	0
src/core/engine-connect.ts	23	0
src/core/engine-sql/alias-fanout-reads.ts	47	0
src/core/engine-sql/connect-gate.ts	11	0
src/core/engine-sql/embedding-provenance.ts	37	0
src/core/engine-sql/engine-migration.ts	238	0
src/core/engine-sql/facts-trust.ts	129	0
src/core/engine-sql/jobs-health.ts	152	0
src/core/engine-sql/mention-reads.ts	119	0
src/core/engine-sql/query-cache-invalidate.ts	27	0
src/core/engine-sql/session-state.ts	182	0
src/core/engine-sql/trust-tier-reads.ts	72	0
src/core/engine-sql/writer-versions.ts	48	0
src/core/persistence/authority.ts	25	0
src/core/persistence/effect-journal.ts	41	0
src/core/persistence/effect-links.ts	2	0
src/core/persistence/fact-purge-path-members.ts	179	0
src/core/persistence/memory-proposals.ts	21	0
src/core/persistence/page-visibility.ts	48	0
src/core/persistence/purge-path-members.ts	249	0
src/core/persistence/schema-admission.ts	5	0
src/core/quarantine.ts	2	0
src/core/reason-trailers.ts	5	0
src/core/rust-engine/chunk-input.ts	22	0
src/core/rust-engine/question-stops.ts	39	0
src/core/rust-engine/store-members/alias-fanout-reads.ts	62	0
src/core/rust-engine/store-members/embeddings.ts	10	0
src/core/rust-engine/store-members/git-effects.ts	36	0
src/core/rust-engine/store-members/owner-only-marks.ts	22	0
src/core/rust-engine/store-members/publication-journal.ts	59	0
src/core/rust-engine/store-members/refresh-store.ts	75	0
src/core/rust-engine/store-members/remote-links.ts	126	0
src/core/rust-engine/store-members/withdrawal-discovery.ts	38	0
src/core/rust-engine/store-members/withdrawal-fence.ts	14	0
src/core/schema-pack/entity-types.ts	44	0
src/core/serve-sync-runner.ts	14	0
src/core/shared-skills/policy.ts	31	0
src/core/shared-skills/publication.ts	91	0
src/core/shared-skills/rust-canonical-files.ts	38	0
src/core/stored-embedding-identity.ts	12	0
src/core/trust/claim-notice.ts	2	0
src/core/trust/claim-state.ts	5	0
src/core/trust/claim.ts	8	0
src/core/types.ts	20	0
src/mcp/server.ts	4	0
test/config-db-merge.test.ts	0	59
test/engine-landing-members-pages.test.ts	0	1
```

Hub units: src/core/engine-members/decide.ts (24); src/core/engine-members/doctor-tallies.ts (1); src/core/engine-members/doctor.ts (5); src/core/engine-members/embed-stale.ts (6); src/core/engine-members/facts-statements.ts (12); src/core/engine-members/governance.ts (6); src/core/engine-members/jobs.ts (9); src/core/engine-members/ledgers.ts (8); src/core/engine-members/list-reads.ts (9); src/core/engine-members/mentions.ts (1); src/core/engine-members/persistence.ts (21); src/core/engine-members/read-statements.ts (9); src/core/engine-members/segmented-writes.ts (2); src/core/engine-members/surfaced-reads.ts (5); src/core/engine-sql/access-setup.ts (38); src/core/engine-sql/entity-reads.ts (43); src/core/engine-sql/fence-repair-records.ts (3); src/core/engine-sql/persistence-claims.ts (3); src/core/engine-sql/source-archive.ts (13); src/core/engine-sql/sources.ts (45); src/core/engine-sql/write-misc.ts (24); src/core/engine.ts (85); src/core/pglite-engine.ts (122); src/core/postgres-engine.ts (135); src/core/rust-engine.ts (4); src/core/rust-engine/member-access.ts (133); src/core/rust-engine/members.ts (40); src/core/rust-engine/members/access.ts (8); src/core/rust-engine/members/content.ts (16); src/core/rust-engine/members/doctor.ts (5); src/core/rust-engine/members/facts.ts (13); src/core/rust-engine/members/jobs.ts (9); src/core/rust-engine/members/ledgers.ts (29); src/core/rust-engine/members/pages.ts (37); src/core/rust-engine/members/persistence.ts (35); src/core/rust-engine/members/records.ts (10); src/core/rust-engine/owner-ipc/confirming-reads.ts (14); src/core/rust-engine/owner-ipc/routes.ts (3); src/core/rust-engine/owner-ipc/typed-member-classes.ts (135); src/core/rust-engine/store-members/access-grants.ts (1); src/core/rust-engine/store-members/access-members.ts (7); src/core/rust-engine/store-members/chunk-queries.ts (1); src/core/rust-engine/store-members/cli-reads-import.ts (1); src/core/rust-engine/store-members/cli-sources.ts (2); src/core/rust-engine/store-members/concept-rebuild.ts (1); src/core/rust-engine/store-members/content-setup.ts (2); src/core/rust-engine/store-members/derived-generations.ts (2); src/core/rust-engine/store-members/doctor-acc.ts (1); src/core/rust-engine/store-members/doctor-derived.ts (1); src/core/rust-engine/store-members/doctor-facts-trust.ts (2); src/core/rust-engine/store-members/doctor-sources.ts (1); src/core/rust-engine/store-members/effect-scans.ts (2); src/core/rust-engine/store-members/effect-worker.ts (10); src/core/rust-engine/store-members/embed-stale-work.ts (5); src/core/rust-engine/store-members/embedding-catalog.ts (4); src/core/rust-engine/store-members/facts-trust.ts (1); src/core/rust-engine/store-members/graduation-catalog.ts (4); src/core/rust-engine/store-members/housekeeping.ts (1); src/core/rust-engine/store-members/index.ts (14); src/core/rust-engine/store-members/jobs-health.ts (1); src/core/rust-engine/store-members/label-door.ts (3); src/core/rust-engine/store-members/list-reads.ts (8); src/core/rust-engine/store-members/mention-pass.ts (1); src/core/rust-engine/store-members/noop-settle.ts (1); src/core/rust-engine/store-members/notifier.ts (9); src/core/rust-engine/store-members/op-checkpoint.ts (4); src/core/rust-engine/store-members/page-body.ts (1); src/core/rust-engine/store-members/page-mutation-reads.ts (1); src/core/rust-engine/store-members/page-ops.ts (1); src/core/rust-engine/store-members/page-visibility.ts (1); src/core/rust-engine/store-members/persistence.ts (3); src/core/rust-engine/store-members/private-provenance.ts (7); src/core/rust-engine/store-members/projection-rebuild.ts (3); src/core/rust-engine/store-members/retention-purge.ts (6); src/core/rust-engine/store-members/schema-detect.ts (6); src/core/rust-engine/store-members/segmented-writes.ts (5); src/core/rust-engine/store-members/session-state.ts (5); src/core/rust-engine/store-members/shared-skill-members.ts (5); src/core/rust-engine/store-members/stats.ts (15); src/core/rust-engine/store-members/takes-reads.ts (1); src/core/rust-engine/store-members/telemetry.ts (2); src/core/rust-engine/store-members/transactions.ts (9); src/core/rust-engine/store-members/trust-withdrawals.ts (1); src/core/rust-engine/store-members/write-misc.ts (3); src/shadow/adapter-digests.generated.ts (192); src/shadow/write-map.ts (59); test/decide-read-request-abort.test.ts (2); test/engine-parity/coverage.ts (141); test/engine-surface-coverage.test.ts (122); test/helpers/postgres-engine-sql-cases.ts (171); test/remote-read-floor.test.ts (2)

### 5.1i: Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (5.1 part 9 of 9)

Depends on: PR-B, 5.1h. Files 211, hub units 2884, A1 1563, test lines 20441.

```
internal/docs/designs/RUST_ENGINE_INTERFACES.md	0	0
rust/crates/gbrain-napi/src/families/facts_conversation.rs	4	0
rust/crates/gbrain-store/src/facts/conversation.rs	2	0
rust/crates/gbrain-store/src/facts/conversation_reads.rs	99	0
scripts/check-silent-read-catches.ts	3	0
scripts/silent-read-rules.ts	60	0
src/cli/main.ts	12	0
src/commands/init.ts	47	0
src/commands/migrations/v0_14_0.ts	12	0
src/commands/migrations/v0_28_0.ts	10	0
src/core/backup/coverage.ts	3	0
src/core/behavior-change-notice.ts	3	0
src/core/config.ts	2	0
src/core/db-lock.ts	2	0
src/core/env-trust.ts	13	0
src/core/last-retrieved.ts	3	0
src/core/mcp-usage.ts	7	0
src/core/op-checkpoint.ts	14	0
src/core/ops/persistence.ts	7	0
src/core/rust-engine/store-capabilities.ts	34	0
src/core/schema-pack/detect.ts	6	0
src/core/schema-pack/lint-rules.ts	5	0
src/core/schema-pack/page-to-alias.ts	1	0
src/core/schema-pack/page-to-link.ts	1	0
src/core/schema-pack/query-cache-invalidator.ts	12	0
src/core/schema-pack/retype.ts	1	0
src/core/schema-pack/review.ts	2	0
src/core/schema-pack/stats.ts	1	0
src/core/schema-pack/sync.ts	5	0
src/core/shared-skills/migration-host-work.ts	2	0
src/core/shared-skills/migration.ts	107	0
src/core/shared-skills/setup-source-policy.ts	3	0
src/core/shared-skills/setup.ts	2	0
test/advisor-backup-coverage.serial.test.ts	0	25
test/backup-coverage.serial.test.ts	0	28
test/backup-pending-continuation.serial.test.ts	0	9
test/backup-verification.serial.test.ts	0	9
test/belief-ledger-restore.test.ts	0	0
test/cli-page-writes.test.ts	0	0
test/doctor-alert-cli-w4.test.ts	0	0
test/doctor-backup-coverage.serial.test.ts	0	26
test/doctor-catalog-probes.test.ts	0	207
test/doctor-purge-mirror-cap.test.ts	0	2
test/doctor-secret-store-read-failure.test.ts	0	3
test/e2e/projection-readiness-plan-postgres.test.ts	0	6
test/engine-gateway.test.ts	0	0
test/engine-open.test.ts	0	0
test/engine-parity/arm-capabilities.ts	0	22
test/engine-parity/coverage.test.ts	0	8
test/engine-parity/fact-callers.ts	0	63
test/engine-parity/fact-widening-fixture.ts	0	60
test/engine-parity/import-command.test.ts	0	0
test/engine-parity/input-refusal.ts	0	22
test/engine-parity/owner-only-marks.test.ts	0	2
test/engine-parity/persistence-fixtures.ts	0	37
test/engine-parity/rust-managed-tally.tsv	0	552
test/engine-parity/rust-managed.ts	0	34
test/engine-parity/schema-detect.test.ts	0	105
test/engine-sql-chunks-batched-write.test.ts	0	0
test/fixtures/engine-swap/plan-before-seed-block.json	0	567
test/fixtures/fold-hook-noop-6712.json	0	38
test/fixtures/goldens/cli/help-and-errors.json	0	3
test/fixtures/goldens/derivation-sweep-sql.json	0	96
test/fixtures/goldens/doctor/content-pglite-human.json	0	1
test/fixtures/goldens/doctor/content-pglite-json.json	0	39
test/fixtures/goldens/doctor/hot-checks-pglite-json.json	0	78
test/fixtures/goldens/doctor/hot-checks-postgres-json.json	0	86
test/fixtures/goldens/doctor/json-pglite-degraded.json	0	19
test/fixtures/goldens/doctor/json-pglite-fresh.json	0	39
test/fixtures/goldens/doctor/json-postgres-fresh.json	0	43
test/fixtures/goldens/doctor/registry-build-checks.json	0	4
test/fixtures/goldens/engine-sql/held-take-rows.json	0	20
test/fixtures/goldens/engine-sql/page-awaits-rederive.json	0	11
test/fixtures/goldens/engine-sql/page-trust-rows.json	0	62
test/fixtures/goldens/migrations/records.json	0	159
test/fixtures/goldens/postgres-engine-gauge/acquires-by-case.json	0	112
test/fixtures/goldens/remote-reads/statements.json	0	182
test/fixtures/goldens/rls-scope-inventory.json	0	8802
test/fixtures/goldens/rust-older-format-backup/MANIFEST.json	0	14
test/fixtures/goldens/rust-older-format-backup/format-7.gbrain-backup	0	0
test/fixtures/goldens/search-c5/notices.json	0	12
test/fixtures/goldens/sql-text-extra/persistence-effect-worker.json	0	146
test/fixtures/goldens/sql-text-extra/persistence-embedding-noop-settle.json	0	73
test/fixtures/goldens/sql-text-extra/persistence-idle-probe.json	0	191
test/fixtures/guards/check-rust-raw-reads.ts/bad-c1-cite/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-c1-cite/src/core/ops/new-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-c1-cite/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-capability-comment/scripts/rust-raw-reads-baseline.tsv	0	1
test/fixtures/guards/check-rust-raw-reads.ts/bad-capability-comment/src/core/ops/new-read.ts	0	23
test/fixtures/guards/check-rust-raw-reads.ts/bad-capability-comment/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite-comment/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite-comment/src/core/ops/new-read.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite-comment/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite/src/core/ops/new-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-columns/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-columns/src/core/ops/new-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-columns/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-flags/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-flags/src/core/ops/new-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-flags/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-kind-lookalike/scripts/rust-raw-reads-baseline.tsv	0	1
test/fixtures/guards/check-rust-raw-reads.ts/bad-kind-lookalike/src/core/ops/new-read.ts	0	25
test/fixtures/guards/check-rust-raw-reads.ts/bad-kind-lookalike/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-refusal-shape/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-refusal-shape/src/core/ops/new-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-refusal-shape/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-rethrow/scripts/rust-raw-reads-baseline.tsv	0	1
test/fixtures/guards/check-rust-raw-reads.ts/bad-rethrow/src/core/duplicate-import-check.ts	0	10
test/fixtures/guards/check-rust-raw-reads.ts/bad-rethrow/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-stale/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-stale/src/core/ops/gone.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-stale/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-unexplained/scripts/rust-raw-reads-baseline.tsv	0	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-unexplained/src/core/ops/new-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-unexplained/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/bad/scripts/rust-raw-reads-baseline.tsv	0	1
test/fixtures/guards/check-rust-raw-reads.ts/bad/src/core/ops/new-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/bad/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/good-capability-code/scripts/rust-raw-reads-baseline.tsv	0	1
test/fixtures/guards/check-rust-raw-reads.ts/good-capability-code/src/core/ops/capability-code.ts	0	16
test/fixtures/guards/check-rust-raw-reads.ts/good-capability-code/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/good-kind-guards/scripts/rust-raw-reads-baseline.tsv	0	1
test/fixtures/guards/check-rust-raw-reads.ts/good-kind-guards/src/core/ops/kind-guards.ts	0	34
test/fixtures/guards/check-rust-raw-reads.ts/good-kind-guards/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/good/scripts/rust-raw-reads-baseline.tsv	0	5
test/fixtures/guards/check-rust-raw-reads.ts/good/src/commands/doctor/checks/x.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/explained.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/gated.ts	0	5
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/open-gap.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/pg-only.ts	0	6
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/scoped-raw-read.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/swallowed.ts	0	4
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/typed.ts	0	4
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/pglite-engine/query.ts	0	3
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/rust-engine/members/foundation.ts	0	5
test/fixtures/guards/check-silent-read-catches.ts/bad-raw-closure/scripts/silent-read-catches-baseline.tsv	0	1
test/fixtures/guards/check-silent-read-catches.ts/bad-raw-closure/src/core/closure.ts	0	12
test/fixtures/managed-import-crash-worker.ts	0	11
test/fixtures/oauth-token-response-bytes.json	0	14
test/held-embedding-approval.test.ts	0	0
test/helpers/amends-link-postgres-cases.ts	0	41
test/helpers/byte-order.ts	0	23
test/helpers/cli-spawn.ts	0	28
test/helpers/consumer-rows-through-raw.ts	0	28
test/helpers/effect-pass-process.ts	0	22
test/helpers/engine-sql-rollback-cases.ts	0	20
test/helpers/facts-conversation-base-sql.ts	0	127
test/helpers/git-smart-http.ts	0	72
test/helpers/hold-forwarded-settings-preload.ts	0	45
test/helpers/live-mcp-servers.ts	0	3
test/helpers/openclaw-skill-plugin-fixture.ts	0	211
test/helpers/persistence-postgres.ts	0	25
test/helpers/persistence-typed-seed.ts	0	91
test/helpers/postgres-write-executor-audit.ts	0	112
test/helpers/read-only-sql.ts	0	14
test/helpers/read-route-allowance.ts	0	17
test/helpers/readiness-engine.ts	0	21
test/helpers/refusing-engine.ts	0	31
test/helpers/rust-by-design-stop.ts	0	55
test/helpers/rust-older-format-fixture.ts	0	29
test/helpers/rust-owner-bench.ts	0	99
test/helpers/rust-owner-child.ts	0	102
test/helpers/segmented-writes-proxy.ts	0	10
test/helpers/shadow-drill-fixtures.ts	0	1
test/helpers/shadow-evidence-scenarios.ts	0	6
test/helpers/source-resolution-reads.ts	0	19
test/helpers/synopsis-segment-hash-cases.ts	0	3
test/helpers/typed-source-reads.ts	0	30
test/helpers/wanted-links-postgres-cases.ts	0	60
test/large-pages/projection-queue-byte-order-index.test.ts	0	89
test/large-pages/streamed-content-sanity.test.ts	0	0
test/migrate-engine-completeness.serial.test.ts	0	2
test/migrate-engine-page-copy-failure.serial.test.ts	0	4
test/migrate-engine-raw-include-deleted.test.ts	0	2
test/persistence-crash-robot.test.ts	0	0
test/projection-readiness-postgres.test.ts	0	109
test/projection-readiness-repeatable-read-postgres.test.ts	0	91
test/rust-embedding-vector-presence.test.ts	0	63
test/rust-engine-capability-classes.test.ts	0	43
test/rust-engine-construct.test.ts	0	70
test/rust-expected-divergence/facts.tsv	0	3
test/rust-expected-divergence/managed_write_scope.tsv	0	3
test/rust-expected-divergence/page_purge.tsv	0	2
test/rust-expected-divergence/trust_fence.tsv	0	2
test/rust-jsonb-key-order.serial.test.ts	0	186
test/rust-stop-pins/batch12-lanes.tsv	0	2
test/rust-stop-pins/ec05-enforced-member.tsv	0	2
test/rust-stop-pins/labelled-only-floors.tsv	0	1
test/rust-stop-pins/lane-1.tsv	0	22
test/rust-stop-pins/lane-10.tsv	0	5
test/rust-stop-pins/lane-11.tsv	0	5
test/rust-stop-pins/lane-12.tsv	0	5
test/rust-stop-pins/lane-13.tsv	0	5
test/rust-stop-pins/lane-19.tsv	0	1
test/rust-stop-pins/lane-2.tsv	0	6
test/rust-stop-pins/lane-3.tsv	0	5
test/rust-stop-pins/lane-4.tsv	0	7
test/rust-stop-pins/lane-5.tsv	0	5
test/rust-stop-pins/lane-6.tsv	0	5
test/rust-stop-pins/lane-7.tsv	0	6
test/rust-stop-pins/lane-8.tsv	0	5
test/rust-stop-pins/lane-9.tsv	0	6
test/rust-stop-pins/remote-access.tsv	0	6
test/rust-stop-pins/sync21-hidden-exact-identity.tsv	0	2
test/rust-stop-pins/sync23-master-doctor.tsv	0	3
test/schema-detect-sql-pin.test.ts	0	59
test/scripts/silent-read-catches.test.ts	0	20
test/serve-http-health.test.ts	0	10
test/sync-pass-live-6712.test.ts	0	0
```

Hub units: src/core/cli-flag-registry.generated.ts (13); src/core/engine-members/decide.ts (12); src/core/engine-members/read-statements.ts (1); src/core/engine.ts (18); src/core/pglite-engine.ts (7); src/core/postgres-engine.ts (70); src/core/rust-engine.ts (2); src/core/rust-engine/member-access.ts (3); src/core/rust-engine/members.ts (270); src/core/rust-engine/members/access.ts (1); src/core/rust-engine/members/content.ts (94); src/core/rust-engine/members/cycle.ts (5); src/core/rust-engine/members/facts.ts (85); src/core/rust-engine/members/foundation.ts (15); src/core/rust-engine/members/jobs.ts (6); src/core/rust-engine/members/ledgers.ts (28); src/core/rust-engine/members/pages.ts (83); src/core/rust-engine/members/persistence.ts (7); src/core/rust-engine/members/records.ts (41); src/core/rust-engine/owner-ipc/confirming-reads.ts (246); src/core/rust-engine/owner-ipc/typed-member-classes.ts (246); src/core/rust-engine/store-members/import-members.ts (1); src/core/rust-engine/store-members/index.ts (2); src/shadow/adapter-digests.generated.ts (86); test/agent-register.test.ts (1); test/append-page-operation-lists.test.ts (2); test/archived-source-scoping.test.ts (3); test/backup-restore-sql-steps.test.ts (6); test/canonical-writer-inventory.test.ts (3); test/collate-agent-session-takes.test.ts (4); test/collate-body-tiling.test.ts (1); test/collate-facts-pages.test.ts (1); test/collate-forecast-journal.test.ts (2); test/collate-git-holds.test.ts (1); test/collate-marker-repair.test.ts (3); test/collate-repair-propose.test.ts (14); test/doctor-rust-owner-client.serial.test.ts (29); test/doctor.test.ts (7); test/engine-open.serial.test.ts (59); test/engine-parity/cli-reads-export.test.ts (4); test/engine-parity/collate-aggregated-lists.test.ts (12); test/engine-parity/collate-doctor-access.test.ts (23); test/engine-parity/collate-engine-sql.test.ts (68); test/engine-parity/collate-ontology-config.test.ts (12); test/engine-parity/collate-persistence-b.test.ts (38); test/engine-parity/collate-referrer-ties.test.ts (14); test/engine-parity/collate-repair-scans.test.ts (11); test/engine-parity/collate-schema-pack-samples.test.ts (14); test/engine-parity/collate-slug-sources.test.ts (12); test/engine-parity/collate-ties.test.ts (17); test/engine-parity/config-ingest.test.ts (2); test/engine-parity/coverage.ts (25); test/engine-parity/cycle-locks.test.ts (1); test/engine-parity/extraction.test.ts (1); test/engine-parity/family-tail-sites.test.ts (17); test/engine-parity/field-usage.test.ts (2); test/engine-parity/harness.ts (50); test/engine-parity/hidden-exact-identity.test.ts (5); test/engine-parity/import-command.test.ts (2); test/engine-parity/import-writes.test.ts (6); test/engine-parity/open-loops.test.ts (3); test/engine-parity/owner-only-row-delete-marks.test.ts (16); test/engine-parity/rust-arm.ts (15); test/engine-parity/rust-tally.ts (24); test/engine-parity/stats-vectors.test.ts (1); test/engine-parity/stats.test.ts (4); test/engine-parity/sync-aliases.test.ts (3); test/engine-parity/takes.test.ts (1); test/engine-parity/timeline-reads.test.ts (1); test/engine-parity/wanted-links.test.ts (5); test/engine-parity/withdrawal-discovery-reads.test.ts (6); test/engine-parity/write-attribution.test.ts (28); test/engine-sql-caller-raw-sql-pins.test.ts (163); test/engine-sql-dynamic-pins-a.test.ts (45); test/engine-sql-dynamic-pins-b.test.ts (44); test/engine-swap-cli.test.ts (13); test/eval-contradictions/no-valid-until-write.test.ts (9); test/family-tail-sites-sql-pin.test.ts (51); test/fix-wave-structural.test.ts (1); test/held-embedding-approval.serial.test.ts (40); test/helpers/config-reader-registry.ts (8); test/helpers/list-reads-caller-sql.ts (179); test/helpers/postgres-engine-sql-cases.ts (86); test/ns-read-move-parity.test.ts (3); test/openclaw-compact-node-loadable.test.ts (3); test/page-row-deleters-guard-6712.test.ts (6); test/persistence-true-up-sites.test.ts (5); test/pregate-allowlist-cache-keys.test.ts (12); test/receipt-coverage.test.ts (2); test/rust-arm-harness.test.ts (51); test/rust-owner-forwarded-writes.test.ts (16); test/rust-parity-tally.test.ts (12); test/rust-raw-sql-inventory.test.ts (68); test/scripts/capability-refusal-rule.test.ts (2); test/scripts/rust-cli-parity-workflow.test.ts (28); test/scripts/rust-engine-addon-shards-workflow.test.ts (87); test/shadow-adapter-identity.test.ts (2); test/st-write-move-parity.test.ts (1); test/trust-write-gate-drift.test.ts (25); test/wakeshift-pr2.serial.test.ts (1)

### 5.2: Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate

Depends on: 5.1i. Files 20, hub units 429, A1 1004, test lines 137.

```
changelog.d/projection-readiness-shared-server.md	0	0
src/commands/doctor/checks/projection-readiness.ts	2	0
src/commands/init-embedding-plane.ts	1	0
src/commands/migrate-engine.ts	29	0
src/core/code-graph-readiness.ts	21	0
src/core/engine-sql/doctor-reads.ts	114	0
src/core/engine-sql/doctor-tallies.ts	51	0
src/core/guardrails.ts	19	0
src/core/link-validity.ts	2	0
src/core/migration-orchestration-lock.ts	35	0
src/core/page-state/credential-reseal.ts	9	0
src/core/page-state/projection-status.ts	2	0
src/core/page-state/projections.ts	39	0
src/core/persistence/maintenance.ts	14	0
src/core/readiness.ts	27	0
src/core/rust-engine/clone-calls.ts	9	0
src/core/rust-engine/receipt-stops.ts	32	0
src/core/rust-engine/store-errors.ts	106	0
src/core/rust-engine/store-members/init-schema.ts	36	0
test/engine-migration-refusal.test.ts	0	10
```

Hub units: src/core/engine-members/doctor-tallies.ts (1); src/core/engine-members/doctor.ts (5); src/core/engine-members/facts-statements.ts (10); src/core/engine-members/jobs.ts (6); src/core/engine-members/persistence.ts (11); src/core/engine.ts (3); src/core/pglite-engine.ts (36); src/core/postgres-engine.ts (36); src/core/rust-engine.ts (1); src/core/rust-engine/member-access.ts (42); src/core/rust-engine/members/content.ts (3); src/core/rust-engine/members/doctor.ts (5); src/core/rust-engine/members/ledgers.ts (6); src/core/rust-engine/members/pages.ts (1); src/core/rust-engine/members/persistence.ts (21); src/core/rust-engine/owner-ipc/typed-member-classes.ts (36); src/core/rust-engine/store-members/chunk-queries.ts (12); src/core/rust-engine/store-members/config.ts (5); src/core/rust-engine/store-members/connect-gate.ts (3); src/core/rust-engine/store-members/doctor-checkpoints.ts (1); src/core/rust-engine/store-members/doctor-derived.ts (1); src/core/rust-engine/store-members/doctor-search.ts (3); src/core/rust-engine/store-members/doctor-tallies.ts (2); src/core/rust-engine/store-members/engine-migration.ts (18); src/core/rust-engine/store-members/housekeeping.ts (13); src/core/rust-engine/store-members/index.ts (4); src/core/rust-engine/store-members/projection-rebuild.ts (11); src/core/rust-engine/store-members/sources.ts (1); src/shadow/write-map.ts (12); test/engine-parity/collate-repair-scans.test.ts (1); test/engine-parity/coverage.ts (36); test/engine-surface-coverage.test.ts (36); test/helpers/postgres-engine-sql-cases.ts (47)

### 5.3: Rust engine page, list, chunk and segmented-write members

Depends on: 5.2. Files 54, hub units 803, A1 1366, test lines 3958.

```
src/core/engine-sql/alias-orphans.ts	53	0
src/core/engine-sql/atom-restore-reads.ts	50	0
src/core/engine-sql/attendance-pages.ts	24	0
src/core/engine-sql/collate-store-reads.ts	9	0
src/core/engine-sql/export-reads.ts	44	0
src/core/engine-sql/meeting-pages.ts	19	0
src/core/engine-sql/overwrite-reads.ts	75	0
src/core/engine-sql/owned-content.ts	67	0
src/core/engine-sql/page-window-chunks.ts	53	0
src/core/engine-sql/slug-spellings.ts	35	0
src/core/output/slug-registry.ts	8	0
src/core/rust-engine/store-members/chunks.ts	36	0
src/core/rust-engine/store-members/collate-store-reads.ts	8	0
src/core/rust-engine/store-members/large-page.ts	22	0
test/apple-contacts-write.test.ts	0	3
test/brain-writer-frontmatter-scan-head.test.ts	0	1
test/brain-writer-walk-prune.test.ts	0	1
test/cold-read-folded-statements.test.ts	0	6
test/content-setup-fresh.test.ts	0	29
test/derivation-sweep-sql-pin.test.ts	0	164
test/e2e/setupdb-owner-only-read-mode.test.ts	0	40
test/e2e/single-write-fast-path-postgres.test.ts	0	10
test/e2e/typed-preparation-reads-guard-postgres.test.ts	0	7
test/enforced-member-store-refusals.test.ts	0	73
test/engine-parity/chunk-reads.test.ts	0	667
test/engine-parity/content-setup.test.ts	0	35
test/engine-parity/delete-page-if-unchanged.test.ts	0	157
test/engine-parity/large-page.test.ts	0	34
test/engine-parity/list-reads.test.ts	0	119
test/engine-parity/owner-only-reads.test.ts	0	203
test/engine-parity/page-lock-anchors.test.ts	0	73
test/engine-parity/stats-pages-by-type-ties.test.ts	0	44
test/engine-parity/unrestricted-fact-list-reads.test.ts	0	138
test/engine-parity/unrestricted-member-page-reads.test.ts	0	73
test/engine-parity/write-outcome-order.test.ts	0	70
test/engine-sql-chunks-batched-write.serial.test.ts	0	180
test/engine-sql-page-awaits-rederive-golden.test.ts	0	61
test/held-row-page-reads-2891.test.ts	0	1
test/large-pages/streamed-content-sanity.serial.test.ts	0	101
test/legacy-token-grant-conversion.test.ts	0	2
test/list-pages-slug-total-order.test.ts	0	1
test/list-pages-updated-asc-total-order.test.ts	0	1
test/list-reads-sql-pin.test.ts	0	75
test/pathological/c5-writer-transfer-cancel.test.ts	0	3
test/purge-cross-source-rederive-10924.test.ts	0	18
test/read-route-allowance.test.ts	0	15
test/reason-scan-shared-reads.test.ts	0	42
test/remote-read-floor.test.ts	0	24
test/remote-read-statements-golden.test.ts	0	97
test/rust-engine-capital-read.test.ts	0	45
test/rust-list-reads-mixed-set.test.ts	0	57
test/rust-missing-store-read-commands.test.ts	0	277
test/typed-preparation-read-abort.test.ts	0	25
test/write-roundtrips-gbra156.test.ts	0	1
```

Hub units: src/core/engine-members/list-reads.ts (24); src/core/engine-members/persistence.ts (1); src/core/engine-members/read-statements.ts (20); src/core/engine.ts (31); src/core/pglite-engine.ts (59); src/core/postgres-engine.ts (59); src/core/rust-engine/member-access.ts (75); src/core/rust-engine/members.ts (15); src/core/rust-engine/members/content.ts (25); src/core/rust-engine/members/facts.ts (1); src/core/rust-engine/members/pages.ts (49); src/core/rust-engine/owner-ipc/confirming-reads.ts (8); src/core/rust-engine/owner-ipc/typed-member-classes.ts (68); src/core/rust-engine/store-members/chunk-queries.ts (30); src/core/rust-engine/store-members/cli-reads-export.ts (10); src/core/rust-engine/store-members/cli-reads-ops.ts (7); src/core/rust-engine/store-members/index.ts (2); src/core/rust-engine/store-members/link-queries.ts (10); src/core/rust-engine/store-members/list-reads.ts (25); src/core/rust-engine/store-members/page-body.ts (9); src/core/rust-engine/store-members/page-mutation-reads.ts (5); src/core/rust-engine/store-members/page-ops.ts (24); src/core/rust-engine/store-members/trust-withdrawals.ts (1); src/shadow/write-map.ts (4); test/engine-parity/cli-reads-export.test.ts (9); test/engine-parity/collate-engine-sql.test.ts (1); test/engine-parity/coverage.ts (60); test/engine-parity/pages.test.ts (47); test/engine-surface-coverage.test.ts (59); test/helpers/postgres-engine-sql-cases.ts (65)

### 5.4: Rust engine page, list, chunk and segmented-write members

Depends on: 5.3. Files 81, hub units 492, A1 2806, test lines 1158.

```
behavior-changes.d/engine_swap_write_count_marked.md	0	0
changelog.d/read-commands-missing-store-rust.md	0	0
changelog.d/rust-engine-page-delete-slug-stores.md	0	0
changelog.d/rust-engine-plain-member-reads.md	0	0
changelog.d/rust-engine-plain-member-writes.md	0	0
changelog.d/rust-engine-put-page-reason-rust.md	0	0
changelog.d/rust-engine-shared-content-rust-reads.md	0	0
changelog.d/rust-engine-slug-trigram.md	0	0
changelog.d/rust-lane-bound-write.md	0	0
changelog.d/rust-lane-getpage-policy-opts.md	0	0
changelog.d/rust-lane-owner-only-pages.md	0	0
changelog.d/rust-lane-page-refs-by-id.md	0	0
changelog.d/rust-lane-raw-read-call-sites.md	0	0
changelog.d/rust-page-mutation-reads.md	0	0
changelog.d/rust-page-window-chunk-reads.md	0	0
changelog.d/rust-writer-claim-release-gate.md	0	0
changelog.d/vorflux-rechunk-chunk-ids-rust.md	0	0
docs/architecture/canonical-writers.tsv	0	0
docs/architecture/coordinated-writes.tsv	0	0
docs/architecture/system-of-record.md	0	0
rust/crates/gbrain-store/tests/multi_writer_conformance.rs	0	0
rust/docs/store/page-mutation-reads.md	0	0
scripts/check-rust-raw-reads.ts	310	0
scripts/core-world-reads-baseline.tsv	20	0
scripts/page-body-readers-baseline.tsv	273	0
scripts/rust-raw-reads-baseline.tsv	87	0
scripts/silent-read-catches-baseline.tsv	61	0
src/commands/frontmatter-install-hook.ts	2	0
src/core/brain-writer.ts	7	0
src/core/chunkers/symbol-resolver.ts	1	0
src/core/code-chunks.ts	1	0
src/core/engine-sql/chat-usage.ts	100	0
src/core/engine-sql/chunks.ts	7	0
src/core/engine-sql/code-edges.ts	13	0
src/core/engine-sql/frontmatter-ids.ts	18	0
src/core/engine-sql/moved-page-reads.ts	51	0
src/core/engine-sql/relational-reads.ts	104	0
src/core/engine-sql/stale-atom-reads.ts	69	0
src/core/engine-sql/trust-proposals.ts	76	0
src/core/engine-sql/write-attribution.ts	131	0
src/core/facts/withdrawal-overlay.ts	37	0
src/core/ghost-pages.ts	6	0
src/core/operation-load.ts	19	0
src/core/ops/attribution.ts	13	0
src/core/ops/get-page-body.ts	3	0
src/core/ops/known-as-of.ts	2	0
src/core/ops/page-upload.ts	1	0
src/core/ops/pages.ts	3	0
src/core/ops/request-tools.ts	8	0
src/core/ops/slug-params.ts	36	0
src/core/ops/storage-manifest.ts	2	0
src/core/ops/tags.ts	4	0
src/core/ops/usage.ts	10	0
src/core/ops/valid-time-read.ts	17	0
src/core/ops/whois.ts	3	0
src/core/output/writer.ts	11	0
src/core/page-body/ingest.ts	6	0
src/core/page-body/projection.ts	23	0
src/core/page-body/read-range.ts	8	0
src/core/page-body/rechunk.ts	12	0
src/core/page-body/schema.ts	1	0
src/core/page-body/segment-conversation.ts	7	0
src/core/page-body/segment-ledger.ts	4	0
src/core/page-body/segment-rewrite.ts	9	0
src/core/page-body/splice.ts	1	0
src/core/page-body/types.ts	1	0
src/core/page-state/snapshot.ts	64	0
src/core/persistence/large-page-guard.ts	2	0
src/core/persistence/managed-atom-sql.ts	41	0
src/core/persistence/page-upload.ts	4	0
src/core/rust-engine/owner-ipc/forward-settings.ts	137	0
src/core/rust-engine/owner-ipc/owner-ops.ts	133	0
src/core/rust-engine/owner-ipc/protocol.ts	5	0
src/core/rust-engine/store-members/code-edges.ts	9	0
src/core/rust-engine/store-members/code-traversal-cache.ts	113	0
src/core/rust-engine/swap-fence-op.ts	33	0
src/core/storage-manifest/find.ts	7	0
src/core/trust/privacy-hold-reply.ts	21	0
test/large-pages/second-write-deferred-retire.test.ts	0	1
test/lock-keys.test.ts	0	18
test/scripts/rust-raw-reads.test.ts	0	132
```

Hub units: src/core/engine-members/embed-stale.ts (1); src/core/engine-members/read-statements.ts (4); src/core/engine-members/segmented-writes.ts (3); src/core/engine.ts (27); src/core/pglite-engine.ts (31); src/core/postgres-engine.ts (31); src/core/rust-engine/member-access.ts (35); src/core/rust-engine/members.ts (2); src/core/rust-engine/members/content.ts (6); src/core/rust-engine/members/facts.ts (1); src/core/rust-engine/members/ledgers.ts (4); src/core/rust-engine/members/pages.ts (20); src/core/rust-engine/members/records.ts (2); src/core/rust-engine/owner-ipc/confirming-reads.ts (2); src/core/rust-engine/owner-ipc/typed-member-classes.ts (33); src/core/rust-engine/owner-ipc/whole-op.ts (68); src/core/rust-engine/store-members/alias-orphans.ts (2); src/core/rust-engine/store-members/embed-stale-work.ts (1); src/core/rust-engine/store-members/index.ts (4); src/core/rust-engine/store-members/page-ops.ts (12); src/core/rust-engine/store-members/repair-page-scans.ts (2); src/core/rust-engine/store-members/segmented-writes.ts (5); src/core/rust-engine/store-members/sources.ts (1); src/core/rust-engine/store-members/takes-reads.ts (1); src/core/rust-engine/store-members/telemetry.ts (1); src/core/rust-engine/store-members/trust-proposals.ts (2); src/core/rust-engine/store-members/trust-tier-reads.ts (5); src/core/rust-engine/store-members/write-attribution.ts (6); src/shadow/write-map.ts (4); test/engine-parity/coverage.ts (33); test/engine-parity/write-attribution.test.ts (13); test/engine-surface-coverage.test.ts (31); test/helpers/postgres-engine-sql-cases.ts (36); test/remote-read-floor.test.ts (1); test/rust-owner-forwarded-writes.test.ts (62)

### 5.5: Rust engine shared members and hub entries

Depends on: 5.1e. Files 3, hub units 57, A1 144, test lines 15.

```
rust/crates/gbrain-napi/src/families/tail_reads.rs	15	0
rust/crates/gbrain-store/src/tail_reads.rs	48	0
test/mcp-instructions-writeback.test.ts	0	8
```

Hub units: src/core/engine-members/jobs.ts (1); src/core/engine.ts (1); src/core/pglite-engine.ts (2); src/core/postgres-engine.ts (2); src/core/rust-engine/member-access.ts (5); src/core/rust-engine/members/access.ts (1); src/core/rust-engine/members/jobs.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (2); src/core/rust-engine/store-members/access-members.ts (5); src/core/rust-engine/store-members/jobs-oauth-clients.ts (30); test/engine-parity/coverage.ts (2); test/engine-surface-coverage.test.ts (2); test/helpers/postgres-engine-sql-cases.ts (3)

### 5.6: Rust engine page, list, chunk and segmented-write members

Depends on: 5.4, 5.5. Files 56, hub units 550, A1 1723, test lines 1902.

```
changelog.d/rust-lane-write-attribution-reads.md	0	0
changelog.d/rust-lane-writer-release.md	0	0
changelog.d/rust-writer-status-reads.md	0	0
changelog.d/vorflux-extract-all-segmented.md	0	0
rust/crates/gbrain-store/src/page_body.rs	21	0
rust/crates/gbrain-store/src/page_mutation_reads.rs	19	0
rust/crates/gbrain-store/tests/tail_reads.rs	0	0
rust/docs/store/tail_reads.md	0	0
src/core/context/compile-view.ts	16	0
src/core/engine-sql/admin-reads.ts	53	0
src/core/engine-sql/link-temporal.ts	500	0
src/core/engine-sql/page-view-digests.ts	42	0
src/core/engine-sql/reflex-reads.ts	18	0
src/core/engine-sql/segment-derive-store.ts	6	0
src/core/engine-sql/slug-spelling-repair.ts	90	0
src/core/engine-sql/synopsis-tier.ts	39	0
src/core/engine-sql/tags.ts	2	0
src/core/link-relationship-notes.ts	11	0
src/core/mentions/referrers-sql.ts	180	0
src/core/page-snapshot-batch.ts	15	0
src/core/page-state/image-seal.ts	7	0
src/core/page-state/revision-backfill-schema.ts	4	0
src/core/page-window/bounded-lead.ts	5	0
src/core/page-window/segmented.ts	9	0
src/core/repair/slug-spelling-guards.ts	15	0
src/core/repair/slug-spelling.ts	20	0
src/core/review-lists.ts	3	0
src/core/rust-engine/store-members/reflex-reads.ts	40	0
src/core/rust-engine/store-members/synopsis-tier.ts	12	0
src/core/rust-engine/store-members/tags.ts	11	0
src/core/search/transcript-quote.ts	10	0
src/core/skillpack/writer-guard.ts	1	0
src/core/slug-spelling-key.ts	2	0
src/core/write-through.ts	4	0
test/bounded-lead.test.ts	0	11
test/e2e/segmented-sync-replace-8729-postgres.test.ts	0	3
test/engine-parity/legacy-slug-spellings-doctor.test.ts	0	69
test/engine-parity/page-read-options.test.ts	0	132
test/engine-parity/segmented-body.test.ts	0	160
test/engine-parity/segmented-ledger-reads.test.ts	0	120
test/engine-parity/stored-slug-spellings.test.ts	0	52
test/engine-parity/write-guards.test.ts	0	248
test/engine-sql-segmented-writes.test.ts	0	184
test/large-pages/chunk-retirement-plan.test.ts	0	4
test/large-pages/gbra117-segmented-classes-window.test.ts	0	1
test/large-pages/publication-seal-bounded.test.ts	0	28
test/large-pages/restore-publication-statement-bound.test.ts	0	15
test/large-pages/segmented-evidence-pipelining.test.ts	0	6
test/large-pages/segmented-typed-writes.test.ts	0	141
test/page-window-chunks-sql.test.ts	0	21
test/projection-rebuild-sql-pin.test.ts	0	281
test/relational-reads-sql-pin.test.ts	0	98
test/segmented-read-concurrent-publish.test.ts	0	3
test/shadow-retrieval-stamp-map.test.ts	0	72
test/slug-spelling-index.test.ts	0	11
test/write-misc-sql-pin.test.ts	0	5
```

Hub units: src/core/engine-members/doctor.ts (10); src/core/engine-members/facts-statements.ts (6); src/core/engine-members/ledgers.ts (3); src/core/engine-members/read-statements.ts (1); src/core/engine.ts (24); src/core/pglite-engine.ts (44); src/core/postgres-engine.ts (44); src/core/rust-engine/member-access.ts (71); src/core/rust-engine/members.ts (1); src/core/rust-engine/members/access.ts (3); src/core/rust-engine/members/content.ts (4); src/core/rust-engine/members/doctor.ts (10); src/core/rust-engine/members/facts.ts (1); src/core/rust-engine/members/pages.ts (19); src/core/rust-engine/members/persistence.ts (6); src/core/rust-engine/members/records.ts (2); src/core/rust-engine/owner-ipc/typed-member-classes.ts (44); src/core/rust-engine/store-members/doctor-acc.ts (1); src/core/rust-engine/store-members/facts-trust.ts (1); src/core/rust-engine/store-members/index.ts (5); src/core/rust-engine/store-members/link-temporal.ts (4); src/core/rust-engine/store-members/page-view-digests.ts (3); src/core/rust-engine/store-members/projection-rebuild.ts (6); src/core/rust-engine/store-members/slug-spelling-repair.ts (10); src/core/rust-engine/store-members/tail-reads.ts (15); src/core/rust-engine/store-members/write-guards.ts (14); src/core/rust-engine/store-members/write-misc.ts (29); src/core/rust-engine/store-members/writer-status.ts (3); src/shadow/write-map.ts (10); test/decide-read-request-abort.test.ts (4); test/engine-parity/collate-engine-sql.test.ts (1); test/engine-parity/coverage.ts (44); test/engine-sql-caller-raw-sql-pins.test.ts (2); test/engine-surface-coverage.test.ts (44); test/family-tail-sites-sql-pin.test.ts (4); test/helpers/postgres-engine-sql-cases.ts (57)

### 5.7: Rust engine access, grants, OAuth, secret store and private pages

Depends on: 5.6. Files 92, hub units 610, A1 1380, test lines 2751.

```
behavior-changes.d/access_migrate_refuses_non_owner_32h.md	0	0
behavior-changes.d/session_cap_tiebreak_lane11.md	0	0
changelog.d/access-attest-pins.md	0	0
changelog.d/access-read-log-parity.md	0	0
changelog.d/client-grant-write-rust.md	0	0
changelog.d/remote-fact-keys-private-title.md	0	0
changelog.d/rescope-guests-rust.md	0	0
changelog.d/rust-engine-access-oauth-rust.md	0	0
changelog.d/rust-engine-auth-list-columns.md	0	0
changelog.d/rust-engine-lane11-session-cap-tiebreak.md	0	0
changelog.d/rust-engine-owner-write-privacy.md	0	0
changelog.d/rust-engine-token-safety-port.md	0	0
changelog.d/rust-engine-v053-client-owner-only.md	0	0
changelog.d/rust-lane-access-rule-writes.md	0	0
changelog.d/rust-lane-access-rules.md	0	0
changelog.d/rust-lane-get-tags-exclude-private.md	0	0
changelog.d/rust-lane-whois-exclude-private.md	0	0
changelog.d/vorflux-access-migrate-pins.md	0	0
changelog.d/vorflux-guest-note-save-rust.md	0	0
changelog.d/vorflux-guest-promote-rust.md	0	0
changelog.d/vorflux-l11-links-federate.md	0	0
changelog.d/vorflux-l11-source-scope-recut.md	0	0
rust/docs/store/guest_promotions.md	0	0
src/commands/access-read-by-nobody.ts	5	0
src/commands/access-read-log.ts	6	0
src/commands/access-rules.ts	1	0
src/commands/access-team.ts	2	0
src/commands/access.ts	18	0
src/commands/auth-client-rows.ts	28	0
src/commands/code-scope.ts	7	0
src/commands/doctor/checks/derived-visibility.ts	5	0
src/commands/doctor/checks/provenance-stamp-drift.ts	2	0
src/core/access/attest-sources.ts	45	0
src/core/access/caller.ts	5	0
src/core/access/federation-exposure.ts	2	0
src/core/access/implicit-placement.ts	5	0
src/core/access/open-pages.ts	29	0
src/core/access/owner-only.ts	0	0
src/core/access/owner.ts	1	0
src/core/access/policy-migrate.ts	10	0
src/core/access/read-log.ts	4	0
src/core/access/requester-scope.ts	8	0
src/core/advisor/collect-mcp-client-fit.ts	7	0
src/core/apple-contacts/identity-match.ts	1	0
src/core/connectors/connector-hold-session.ts	6	0
src/core/context/session-state.ts	36	0
src/core/cycle/dream-provenance.ts	9	0
src/core/engine-sql/collate-guest-sources.ts	33	0
src/core/engine-sql/entity-identities.ts	179	0
src/core/engine-sql/federation-exposure.ts	34	0
src/core/engine-sql/secret-store.ts	237	0
src/core/entities/identity-decisions.ts	2	0
src/core/entity-identity.ts	23	0
src/core/rust-engine/store-members/admin-reads.ts	17	0
src/core/rust-engine/store-members/facts-provenance.ts	16	0
src/core/secret-store/marker-sql.ts	0	0
src/core/secret-store/store.ts	37	0
test/access-archived-personal-source.serial.test.ts	0	79
test/access-archived-personal-source.test.ts	0	140
test/access-binding.test.ts	0	3
test/access-federated-member-writes.test.ts	0	9
test/access-members.test.ts	0	4
test/access-owner-protected-sections-gst3058.test.ts	0	4
test/access-read-log-refusals.test.ts	0	101
test/admin-grant-outcome.serial.test.ts	0	5
test/archived-source-grant-reads.test.ts	0	2
test/caller-access-preparation-deadline.test.ts	0	103
test/doctor-hidden-by-search-policy.test.ts	0	1
test/e2e/access-token-grants.test.ts	0	2
test/e2e/typed-preparation-reads-deadline-postgres.test.ts	0	99
test/engine-parity/access-flag.test.ts	0	42
test/engine-parity/access-read-log.test.ts	0	188
test/engine-parity/access-setup.test.ts	0	161
test/engine-parity/attest-rights.test.ts	0	92
test/engine-parity/fact-visibility-widening.test.ts	0	178
test/engine-parity/open-pages.test.ts	0	177
test/engine-parity/source-federate-writes.test.ts	0	141
test/engine-sql-client-grant-pins.test.ts	0	162
test/federation-exposure-warn.test.ts	0	4
test/legacy-token-grant-missing-row.test.ts	0	40
test/list-pages-source-scope.test.ts	0	2
test/oauth.test.ts	0	22
test/persistence-sqlengine-member-views.test.ts	0	76
test/postgres-rls-scope-inventory.test.ts	0	2
test/qm-memory-tools.test.ts	0	3
test/qm-scope-writes.test.ts	0	23
test/request-meta-session.test.ts	0	3
test/rescope-target-old-schema.test.ts	0	63
test/rust-privacy-policy-field-names.test.ts	0	102
test/source-scope-resolver.test.ts	0	2
test/token-member-cli-parity.serial.test.ts	0	347
test/utc-jsonb-time.test.ts	0	37
```

Hub units: src/core/engine-members/doctor.ts (1); src/core/engine-members/facts-statements.ts (3); src/core/engine-members/governance.ts (4); src/core/engine-members/jobs.ts (1); src/core/engine-members/ledgers.ts (17); src/core/engine-members/persistence.ts (17); src/core/engine-members/read-statements.ts (2); src/core/engine-members/surfaced-reads.ts (6); src/core/engine.ts (6); src/core/pglite-engine.ts (55); src/core/postgres-engine.ts (55); src/core/rust-engine/member-access.ts (54); src/core/rust-engine/members/access.ts (13); src/core/rust-engine/members/cycle.ts (4); src/core/rust-engine/members/doctor.ts (1); src/core/rust-engine/members/facts.ts (5); src/core/rust-engine/members/jobs.ts (2); src/core/rust-engine/members/pages.ts (2); src/core/rust-engine/members/persistence.ts (19); src/core/rust-engine/members/records.ts (10); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (56); src/core/rust-engine/store-members/access-grants.ts (2); src/core/rust-engine/store-members/access-policy.ts (1); src/core/rust-engine/store-members/access-read-log.ts (6); src/core/rust-engine/store-members/access-setup.ts (13); src/core/rust-engine/store-members/cli-entities.ts (1); src/core/rust-engine/store-members/doctor-derived.ts (1); src/core/rust-engine/store-members/dream-cycle.ts (4); src/core/rust-engine/store-members/entity-identities.ts (6); src/core/rust-engine/store-members/index.ts (5); src/core/rust-engine/store-members/jobs-access-tokens.ts (1); src/core/rust-engine/store-members/jobs-client-grants.ts (1); src/core/rust-engine/store-members/secret-store.ts (18); src/core/rust-engine/store-members/session-state.ts (3); src/core/rust-engine/store-members/sources.ts (1); src/shadow/write-map.ts (18); test/engine-parity/collate-engine-sql.test.ts (1); test/engine-parity/coverage.ts (55); test/engine-parity/pages.test.ts (3); test/engine-surface-coverage.test.ts (55); test/family-tail-sites-sql-pin.test.ts (2); test/helpers/postgres-engine-sql-cases.ts (79)

### 5.8: Rust engine access, grants, OAuth, secret store and private pages

Depends on: 5.7. Files 78, hub units 843, A1 2307, test lines 3527.

```
changelog.d/rust-engine-managed-write-scope.md	0	0
changelog.d/rust-engine-repair-visibility-apply-rust.md	0	0
changelog.d/vorflux-guest-sources-rust.md	0	0
scripts/chunk-visibility-baseline.tsv	6	0
src/commands/guests.ts	1	0
src/commands/serve-http-admin-api.ts	41	0
src/core/eligibility/activation.ts	12	0
src/core/eligibility/stamp.ts	9	0
src/core/engine-sql/doctor-join.ts	50	0
src/core/engine-sql/guest-notes.ts	113	0
src/core/engine-sql/open-facts-scans.ts	66	0
src/core/engine-sql/open-twins.ts	31	0
src/core/engine-sql/private-label-scans.ts	62	0
src/core/engine-sql/repair-applies.ts	201	0
src/core/engine-sql/secret-spans-rows.ts	157	0
src/core/engine-sql/sync-status-reads.ts	210	0
src/core/engine-sql/visibility-scans.ts	63	0
src/core/eval-contradictions/scoped-read.ts	4	0
src/core/guests/admission.ts	10	0
src/core/guests/marker.ts	5	0
src/core/guests/owner-credentials.ts	2	0
src/core/guests/promote.ts	5	0
src/core/guests/sources.ts	20	0
src/core/guests/stamp-readable.ts	2	0
src/core/harness/client-setup.ts	5	0
src/core/identity/owner-entity-record.ts	2	0
src/core/identity/owner.ts	9	0
src/core/identity/speaker-owner.ts	1	0
src/core/ops/admin.ts	19	0
src/core/persistence/administration.ts	21	0
src/core/persistence/blocking-effects.ts	18	0
src/core/persistence/git-durability-administration.ts	11	0
src/core/persistence/git-push-holds.ts	4	0
src/core/persistence/identity.ts	42	0
src/core/persistence/managed-mode.ts	16	0
src/core/persistence/parked-groups.ts	2	0
src/core/persistence/sync-administration.ts	1	0
src/core/persistence/transfer-administration.ts	3	0
src/core/persistence/unbound-source.ts	36	0
src/core/persistence/writer-versions.ts	4	0
src/core/repair/private-labels.ts	15	0
src/core/repair/provenance.ts	6	0
src/core/repair/visibility.ts	18	0
src/core/rust-engine/store-members/worktree-claim.ts	55	0
src/core/rust-engine/store-members/writer-admin.ts	54	0
src/core/secret-store/spool.ts	1	0
src/core/sync-identity-downgrades.ts	35	0
src/core/sync-reconcile.ts	9	0
src/core/sync-rename-identity.ts	11	0
src/core/trust/provenance-drift.ts	10	0
src/core/verbs/entity-card-identity.ts	4	0
test/delta-cursor-integrity.test.ts	0	25
test/doctor-atom-provenance-drift.test.ts	0	5
test/engine-parity/cli-reads-ops.test.ts	0	640
test/engine-parity/guest-note-save.test.ts	0	110
test/engine-parity/guest-promote.test.ts	0	157
test/engine-parity/guest-sources.test.ts	0	148
test/engine-parity/guests-grant-owner-clients.test.ts	0	90
test/engine-parity/local-writer-admin.test.ts	0	215
test/engine-parity/page-visibility.test.ts	0	309
test/engine-parity/segmented-mirror-effects.test.ts	0	129
test/engine-parity/session-state-cap.test.ts	0	153
test/engine-parity/session-state.test.ts	0	230
test/engine-parity/sync-import-provenance.test.ts	0	86
test/engine-parity/writer-admin.test.ts	0	216
test/helpers/owner-identity-members.ts	0	18
test/owner-flip-typed-reads.test.ts	0	61
test/page-visibility-create-reads.test.ts	0	94
test/page-visibility-sql-pin.test.ts	0	115
test/pathological/s-classic-byte-paths.test.ts	0	1
test/persistence-admin-lock-typed-read.test.ts	0	116
test/persistence-administration.test.ts	0	2
test/persistence-writer-admin-lock.test.ts	0	27
test/rust-engine-owner-only-form-in.test.ts	0	26
test/rust-engine-shell.test.ts	0	77
test/rust-retirement-hop-policy.test.ts	0	57
test/secret-store-backup.test.ts	0	5
test/session-state-gc.test.ts	0	14
```

Hub units: src/core/engine-members/doctor.ts (10); src/core/engine-members/facts-statements.ts (20); src/core/engine-members/jobs.ts (1); src/core/engine-members/persistence.ts (20); src/core/engine-members/read-statements.ts (4); src/core/engine.ts (22); src/core/pglite-engine.ts (76); src/core/postgres-engine.ts (76); src/core/rust-engine/member-access.ts (79); src/core/rust-engine/members/content.ts (2); src/core/rust-engine/members/doctor.ts (8); src/core/rust-engine/members/facts.ts (21); src/core/rust-engine/members/jobs.ts (1); src/core/rust-engine/members/ledgers.ts (3); src/core/rust-engine/members/pages.ts (17); src/core/rust-engine/members/persistence.ts (20); src/core/rust-engine/members/records.ts (4); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (76); src/core/rust-engine/store-members/cli-reads-import.ts (2); src/core/rust-engine/store-members/cli-sources.ts (3); src/core/rust-engine/store-members/doctor-acc.ts (3); src/core/rust-engine/store-members/doctor-join.ts (5); src/core/rust-engine/store-members/doctor-persistence.ts (2); src/core/rust-engine/store-members/facts-repair.ts (3); src/core/rust-engine/store-members/guest-notes.ts (7); src/core/rust-engine/store-members/guest-sources.ts (2); src/core/rust-engine/store-members/index.ts (7); src/core/rust-engine/store-members/jobs-spend-log.ts (1); src/core/rust-engine/store-members/op-checkpoint.ts (1); src/core/rust-engine/store-members/owner-scans.ts (1); src/core/rust-engine/store-members/page-visibility.ts (2); src/core/rust-engine/store-members/repair-applies.ts (7); src/core/rust-engine/store-members/repair-bookkeeping.ts (1); src/core/rust-engine/store-members/repair-plan-scans.ts (1); src/core/rust-engine/store-members/secret-store.ts (15); src/core/rust-engine/store-members/sync-status-reads.ts (15); src/core/rust-engine/store-members/takes-reads.ts (2); src/core/rust-engine/store-members/telemetry.ts (4); src/core/rust-engine/store-members/trust-fence.ts (1); src/core/rust-engine/store-members/trust-tier-reads.ts (1); src/core/rust-engine/store-members/visibility-scans.ts (17); src/shadow/write-map.ts (27); test/engine-parity/coverage.ts (75); test/engine-parity/harness.ts (1); test/engine-parity/takes.test.ts (2); test/engine-sql-caller-raw-sql-pins.test.ts (3); test/engine-surface-coverage.test.ts (75); test/helpers/postgres-engine-sql-cases.ts (93); test/refresh-barrier-state-audit.test.ts (3)

### 5.9: Rust engine chronicle ledgers, dream cycle and briefs

Depends on: 5.6. Files 14, hub units 236, A1 1850, test lines 125.

```
src/commands/sources-lifecycle.ts	6	0
src/core/context/proactive-brief.ts	59	0
src/core/engine-sql/brief-reads.ts	119	0
src/core/engine-sql/budget-ledger-writes.ts	108	0
src/core/engine-sql/chronicle-events.ts	171	0
src/core/engine-sql/chronicle-executor.ts	197	0
src/core/engine-sql/chronicle-reads.ts	93	0
src/core/engine-sql/cycle-locks.ts	54	0
src/core/engine-sql/extract-bookkeeping.ts	104	0
src/core/engine-sql/git-gap-census.ts	125	0
src/core/engine-sql/loop-mutes.ts	115	0
src/core/engine-sql/pinned-questions.ts	101	0
src/core/engine-sql/sweep-reads.ts	111	0
src/core/engine-sql/volunteer-events.ts	71	0
```

Hub units: src/core/engine-members/jobs.ts (10); src/core/engine-members/read-statements.ts (6); src/core/engine-sql/take-proposals.ts (63); src/core/pglite-engine.ts (16); src/core/postgres-engine.ts (16); src/core/rust-engine/member-access.ts (6); src/core/rust-engine/members/jobs.ts (10); src/core/rust-engine/members/pages.ts (6); src/core/rust-engine/owner-ipc/typed-member-classes.ts (16); src/core/rust-engine/store-members/brief-reads.ts (9); src/core/rust-engine/store-members/index.ts (1); src/core/rust-engine/store-members/jobs-wake.ts (11); src/shadow/write-map.ts (5); test/engine-parity/coverage.ts (16); test/engine-sql-caller-raw-sql-pins.test.ts (11); test/engine-sql-dynamic-pins-b.test.ts (2); test/engine-surface-coverage.test.ts (16); test/helpers/postgres-engine-sql-cases.ts (16)

### 5.10: Rust engine chronicle ledgers, dream cycle and briefs

Depends on: 5.7, 5.9. Files 100, hub units 1814, A1 3808, test lines 2795.

```
behavior-changes.d/chronicle_day_utc_lane6.md	0	0
changelog.d/rust-chronicle-decision.md	0	0
changelog.d/rust-engine-chronicle-utc.md	0	0
docs/architecture/key-files/google-and-loops-continued.md	0	0
docs/architecture/key-files/google-and-loops.md	0	0
src/commands/dream-retriage.ts	3	0
src/commands/enrich.ts	6	0
src/core/advisor/collect-chronicle.ts	6	0
src/core/belief/writers.ts	6	0
src/core/budget/daily-ledger.ts	14	0
src/core/chronicle/backfill.ts	5	0
src/core/chronicle/campaign.ts	5	0
src/core/chronicle/event-identity.ts	1	0
src/core/chronicle/execute.ts	16	0
src/core/chronicle/ledger-stats.ts	6	0
src/core/chronicle/ledger.ts	16	0
src/core/chronicle/publish.ts	5	0
src/core/cycle.ts	8	0
src/core/cycle/bookkeeping-gc.ts	3	0
src/core/cycle/calibration-profile.ts	28	0
src/core/cycle/chronicle.ts	7	0
src/core/cycle/dream-breaker.ts	8	0
src/core/cycle/dream-taint.ts	3	0
src/core/cycle/dream-write-deferral.ts	4	0
src/core/cycle/filing-rules.ts	5	0
src/core/cycle/pattern-claim-sources.ts	1	0
src/core/cycle/patterns.ts	4	0
src/core/cycle/phantom-redirect-managed.ts	8	0
src/core/cycle/phantom-redirect.ts	11	0
src/core/cycle/phases/consolidate.ts	12	0
src/core/cycle/source-window.ts	8	0
src/core/cycle/synthesize-completion.ts	19	0
src/core/cycle/synthesize-postprocess.ts	6	0
src/core/cycle/synthesize-verify-epochs.ts	3	0
src/core/cycle/synthesize.ts	5	0
src/core/cycle/unindexed-files.ts	1	0
src/core/engine-sql/calibration-profiles.ts	51	0
src/core/engine-sql/chronicle-ledger.ts	138	0
src/core/engine-sql/cycle-reads.ts	53	0
src/core/engine-sql/derivation-trust.ts	82	0
src/core/engine-sql/files-ops.ts	262	0
src/core/engine-sql/generation-atom-reads.ts	64	0
src/core/engine-sql/generation-page-rows.ts	74	0
src/core/engine-sql/jobs-checks.ts	319	0
src/core/engine-sql/jobs-subagent.ts	395	0
src/core/engine-sql/open-loops.ts	2	0
src/core/generations/adapters/atoms.ts	6	0
src/core/generations/adapters/chronicle-events.ts	18	0
src/core/generations/adapters/page.ts	13	0
src/core/generations/adapters/single-page.ts	2	0
src/core/generations/adapters/synthesis.ts	3	0
src/core/google/loop-catchup.ts	8	0
src/core/google/loop-detect.ts	5	0
src/core/google/loops-enqueue.ts	4	0
src/core/grants/lifecycle.ts	9	0
src/core/ingestion/applied-captures.ts	6	0
src/core/loops/loops-store.ts	13	0
src/core/mcp-request-log-retention.ts	12	0
src/core/minions/queue-families.ts	2	0
src/core/minions/queue.ts	200	0
src/core/minions/spend-authorization.ts	15	0
src/core/minions/sync-queue-wake.ts	4	0
src/core/ops/chronicle.ts	1	0
src/core/ops/loops.ts	41	0
src/core/rust-engine/store-members/chronicle-reads.ts	25	0
src/core/storage-manifest/door.ts	3	0
src/core/trust/page-write.ts	15	0
src/core/trust/taint.ts	28	0
test/brief-loop-rank-tiebreak.test.ts	0	29
test/calibration-profile.test.ts	0	38
test/chronicle-executor-sql-pin.test.ts	0	78
test/chronicle-reservations-prune.test.ts	0	51
test/cli-dispatch-lifecycle.serial.test.ts	0	2
test/cli-dream-engine-warn.test.ts	0	2
test/cycle-synthesize-reattach-batched-11044.test.ts	0	30
test/cycle/regression-pr-wave-r1-r2-r4.test.ts	0	2
test/dream-breaker.test.ts	0	1
test/dream-cycle-sites-sql-pin.test.ts	0	317
test/engine-open-lifecycle.test.ts	0	1
test/engine-parity/brief-reads.test.ts	0	236
test/engine-parity/budget-ledger-writes.test.ts	0	87
test/engine-parity/chronicle-backfill.test.ts	0	75
test/engine-parity/chronicle-coverage-gap.test.ts	0	63
test/engine-parity/chronicle-reservations.test.ts	0	59
test/engine-parity/chunk-page-segmented.test.ts	0	25
test/engine-parity/cycle-source-window.test.ts	0	66
test/engine-parity/dream-config-members.test.ts	0	128
test/engine-parity/lifecycle.test.ts	0	15
test/engine-parity/local-writer-rotate.test.ts	0	394
test/engine-parity/loop-mutes.test.ts	0	217
test/engine-parity/page-id-draws.test.ts	0	86
test/enrich-background-consent.test.ts	0	5
test/helpers/legacy-coalesce-matrix.ts	0	4
test/helpers/synthetic-generation.ts	0	23
test/loops-noise-5012.test.ts	0	24
test/loops-remote-scope-notice-7286.test.ts	0	1
test/loops-source-read-failure-8452.test.ts	0	1
test/mcp-client-lifecycle.test.ts	0	1
test/ops-loops.test.ts	0	43
test/pathological/a24-phantom-redirect-cursor.test.ts	0	3
```

Hub units: src/core/engine-members/cycle-reads.ts (4); src/core/engine-members/decide.ts (1); src/core/engine-members/doctor.ts (3); src/core/engine-members/facts-statements.ts (24); src/core/engine-members/fence-projection.ts (1); src/core/engine-members/governance.ts (8); src/core/engine-members/jobs.ts (53); src/core/engine-members/ledgers.ts (7); src/core/engine-members/persistence.ts (23); src/core/engine-members/read-statements.ts (3); src/core/engine.ts (44); src/core/pglite-engine.ts (165); src/core/postgres-engine.ts (166); src/core/rust-engine/member-access.ts (128); src/core/rust-engine/members.ts (1); src/core/rust-engine/members/content.ts (2); src/core/rust-engine/members/cycle.ts (26); src/core/rust-engine/members/doctor.ts (3); src/core/rust-engine/members/facts.ts (35); src/core/rust-engine/members/jobs.ts (57); src/core/rust-engine/members/ledgers.ts (6); src/core/rust-engine/members/pages.ts (3); src/core/rust-engine/members/persistence.ts (23); src/core/rust-engine/members/records.ts (11); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (170); src/core/rust-engine/store-members/budget-ledger.ts (5); src/core/rust-engine/store-members/calibration-profiles.ts (1); src/core/rust-engine/store-members/chronicle-events.ts (15); src/core/rust-engine/store-members/chronicle-ledger.ts (15); src/core/rust-engine/store-members/cli-entities.ts (1); src/core/rust-engine/store-members/cycle-reads.ts (4); src/core/rust-engine/store-members/derivation-trust.ts (4); src/core/rust-engine/store-members/derived-generations.ts (4); src/core/rust-engine/store-members/doctor-acc.ts (2); src/core/rust-engine/store-members/dream-config.ts (2); src/core/rust-engine/store-members/dream-cycle.ts (24); src/core/rust-engine/store-members/dream-journal.ts (3); src/core/rust-engine/store-members/facts-cycle.ts (3); src/core/rust-engine/store-members/facts-phantom.ts (13); src/core/rust-engine/store-members/facts-trust-owner.ts (4); src/core/rust-engine/store-members/fence-census.ts (1); src/core/rust-engine/store-members/fence-projection.ts (1); src/core/rust-engine/store-members/files-ops.ts (6); src/core/rust-engine/store-members/index.ts (12); src/core/rust-engine/store-members/jobs-checks.ts (2); src/core/rust-engine/store-members/jobs-client-grants.ts (1); src/core/rust-engine/store-members/jobs-oauth-revocation.ts (3); src/core/rust-engine/store-members/jobs-queue.ts (53); src/core/rust-engine/store-members/jobs-spend-log.ts (1); src/core/rust-engine/store-members/jobs-spend.ts (2); src/core/rust-engine/store-members/jobs-subagent.ts (7); src/core/rust-engine/store-members/jobs.ts (28); src/core/rust-engine/store-members/label-door.ts (1); src/core/rust-engine/store-members/loop-mutes.ts (9); src/core/rust-engine/store-members/ontology.ts (2); src/core/rust-engine/store-members/open-loops.ts (5); src/core/rust-engine/store-members/takes-reads.ts (1); src/core/rust-engine/store-members/takes.ts (1); src/core/rust-engine/store-members/telemetry.ts (2); src/core/rust-engine/store-members/trust-proposals.ts (2); src/core/rust-engine/store-members/versions.ts (1); src/shadow/write-map.ts (66); test/engine-parity/coverage.ts (165); test/engine-parity/family-tail-sites.test.ts (8); test/engine-surface-coverage.test.ts (165); test/helpers/postgres-engine-sql-cases.ts (199); test/refresh-barrier-state-audit.test.ts (1); test/remote-read-floor.test.ts (1)

### 6.1: Rust engine links, mentions, backlinks and timeline reads

Depends on: 5.10. Files 47, hub units 1194, A1 1987, test lines 2407.

```
changelog.d/rust-lane-graph-path-order.md	0	0
changelog.d/rust-lane-relink.md	0	0
changelog.d/vorflux-l11-ra1-r2-entities.md	0	0
src/commands/doctor/checks/entity-duplicates.ts	9	0
src/commands/edges-backfill.ts	5	0
src/commands/graph-query.ts	6	0
src/core/by-mention.ts	5	0
src/core/engine-sql/link-slug-reads.ts	43	0
src/core/engine-sql/links.ts	40	0
src/core/engine-sql/manual-links.ts	129	0
src/core/engine-sql/search-vector.ts	24	0
src/core/enrichment-service.ts	3	0
src/core/entities/resolve.ts	46	0
src/core/link-reconciliation.ts	27	0
src/core/link-relationships.ts	26	0
src/core/link-single-value.ts	2	0
src/core/link-temporal-apply.ts	18	0
src/core/links-fence-projection.ts	13	0
src/core/mentions/coverage.ts	36	0
src/core/mentions/pass.ts	85	0
src/core/ops/graph-rank.ts	13	0
src/core/page-body/segment-links.ts	19	0
src/core/rust-engine/store-members/graph.ts	32	0
src/core/rust-engine/store-members/link-refresh.ts	41	0
src/core/rust-engine/store-members/link-temporal-dates.ts	15	0
src/core/rust-engine/store-members/manual-links.ts	50	0
src/core/verbs/entity-card.ts	45	0
src/core/verbs/entity-variants.ts	80	0
test/auto-link-targeted-probe-2544.test.ts	0	3
test/e2e/amends-link-postgres.test.ts	0	2
test/e2e/link-temporal-apply-order-postgres.test.ts	0	73
test/edges-backfill-max-chunks.test.ts	0	1
test/engine-parity/entity-basename.test.ts	0	110
test/engine-parity/entity-fuzzy.test.ts	0	119
test/engine-parity/migrate-engine-source.test.ts	0	187
test/engine-parity/resolve-reads.test.ts	0	243
test/engine-parity/restriction-flag-reads.test.ts	0	118
test/engine-parity/valid-time-member-reads.test.ts	0	130
test/entity-basename-sql.test.ts	0	34
test/entity-fuzzy-candidates-sql.test.ts	0	43
test/extraction-lag-statement-budget-10994.test.ts	0	7
test/helpers/entity-lookup-fault.ts	0	27
test/helpers/entity-names-parity.ts	0	10
test/helpers/entity-records-scenarios.ts	0	8
test/helpers/mention-count-gap.ts	0	233
test/link-temporal-members.test.ts	0	99
test/rust-store-entity-feature-coverage.test.ts	0	37
```

Hub units: src/core/engine-members/doctor.ts (2); src/core/engine-members/facts-statements.ts (1); src/core/engine-members/governance.ts (1); src/core/engine-members/ledgers.ts (2); src/core/engine-members/mentions.ts (29); src/core/engine-members/persistence.ts (1); src/core/engine-members/read-statements.ts (28); src/core/engine.ts (38); src/core/pglite-engine.ts (102); src/core/postgres-engine.ts (102); src/core/rust-engine/member-access.ts (109); src/core/rust-engine/members.ts (2); src/core/rust-engine/members/content.ts (39); src/core/rust-engine/members/doctor.ts (2); src/core/rust-engine/members/facts.ts (2); src/core/rust-engine/members/pages.ts (61); src/core/rust-engine/owner-ipc/routes.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (101); src/core/rust-engine/store-members/cli-entities.ts (26); src/core/rust-engine/store-members/cli-reads-import.ts (3); src/core/rust-engine/store-members/doctor-pages.ts (3); src/core/rust-engine/store-members/entity-identities.ts (5); src/core/rust-engine/store-members/facts-cycle.ts (1); src/core/rust-engine/store-members/index.ts (3); src/core/rust-engine/store-members/link-queries.ts (37); src/core/rust-engine/store-members/link-temporal.ts (27); src/core/rust-engine/store-members/mention-pass.ts (29); src/core/rust-engine/store-members/sweep-reads.ts (2); src/shadow/write-map.ts (39); test/engine-parity/collate-engine-sql.test.ts (5); test/engine-parity/collate-ties.test.ts (1); test/engine-parity/coverage.ts (102); test/engine-parity/links.test.ts (37); test/engine-surface-coverage.test.ts (102); test/helpers/postgres-engine-sql-cases.ts (147); test/remote-read-floor.test.ts (2)

### 6.2: Rust engine links, mentions, backlinks and timeline reads

Depends on: 5.8, 6.1. Files 33, hub units 602, A1 294, test lines 5499.

```
changelog.d/vorflux-l11-entity-variants-recut.md	0	0
rust/crates/gbrain-store/src/timeline.rs	6	0
src/commands/reconcile-links.ts	1	0
src/core/engine-sql/timeline-reads.ts	20	0
src/core/engine-sql/wanted-links.ts	22	0
src/core/mentions/newer-mentions.ts	5	0
src/core/mentions/referrers.ts	31	0
src/core/mentions/stale.ts	5	0
src/core/ops/backlinks-paged.ts	11	0
src/core/rust-engine/store-members/links.ts	47	0
src/core/rust-engine/store-members/timeline.ts	25	0
src/core/search/entity-anchor.ts	18	0
src/core/search/graph-signals.ts	3	0
src/core/search/read-policy-sql.ts	17	0
src/core/verbs/entity-names.ts	7	0
src/core/verbs/entity-text-mentions.ts	5	0
test/e2e/mentions-coverage-count-gap.test.ts	0	80
test/e2e/wanted-links-postgres.test.ts	0	2
test/engine-parity/entity-anchor-reads.test.ts	0	91
test/engine-parity/entity-card-option-reads.test.ts	0	404
test/engine-parity/entity-card-timeline.test.ts	0	104
test/engine-parity/entity-names-siblings.test.ts	0	45
test/engine-parity/link-read-options.test.ts	0	502
test/engine-parity/person-duplicates.test.ts	0	161
test/engine-parity/referrer-reads.test.ts	0	219
test/entity-card-capability-refusal.test.ts	0	92
test/entity-card-name-variants.test.ts	0	14
test/entity-card-perf.slow.test.ts	0	7
test/mentions-coverage-count-gap.test.ts	0	35
test/mentions-coverage-version.test.ts	0	16
test/rust-remote-links-writer-policy.test.ts	0	110
test/rust-writer-policy-shapes.test.ts	0	31
test/search/graph-signals.test.ts	0	14
```

Hub units: src/core/engine-members/mentions.ts (8); src/core/engine.ts (1); src/core/pglite-engine.ts (9); src/core/postgres-engine.ts (10); src/core/rust-engine/member-access.ts (10); src/core/rust-engine/members.ts (3); src/core/rust-engine/members/content.ts (4); src/core/rust-engine/members/pages.ts (8); src/core/rust-engine/owner-ipc/typed-member-classes.ts (9); src/core/rust-engine/store-members/mention-pass.ts (9); test/engine-parity/collate-referrer-ties.test.ts (3); test/engine-parity/coverage.ts (9); test/engine-sql-caller-raw-sql-pins.test.ts (493); test/engine-surface-coverage.test.ts (9); test/helpers/postgres-engine-sql-cases.ts (17)

### 6.3: Rust engine job queue, telemetry, notifier and spend log

Depends on: 6.2. Files 43, hub units 1018, A1 1355, test lines 1658.

```
behavior-changes.d/jobs_owner_writes_rust.md	0	0
changelog.d/jobs-owner-writes.md	0	0
changelog.d/rust-derivation-sweep.md	0	0
changelog.d/rust-engine-collate-sweep.md	0	0
changelog.d/rust-engine-effect-worker.md	0	0
changelog.d/vorflux-worker-liveness-rust.md	0	0
changelog.d/vorflux-worker-stall-count-rust.md	0	0
docs/architecture/key-files/core-minions-2.md	0	0
src/core/advisor/collect-stalled-jobs.ts	7	0
src/core/ai/chat-usage.ts	5	0
src/core/content-drift-sweep.ts	1	0
src/core/context/volunteer-events.ts	3	0
src/core/context/volunteer.ts	7	0
src/core/engine-sql/jobs-insight.ts	131	0
src/core/engine-sql/jobs-status.ts	300	0
src/core/google/people-calendar-sweep.ts	9	0
src/core/minions/handlers/embed-backfill.ts	20	0
src/core/minions/handlers/subagent-oneshot.ts	26	0
src/core/minions/handlers/subagent.ts	14	0
src/core/minions/handlers/sync-job-drain.ts	19	0
src/core/minions/handlers/sync.ts	44	0
src/core/rust-engine/store-members/jobs-insight.ts	12	0
test/chat-usage-pricing-overrides.test.ts	0	4
test/chat-usage-typed-members.test.ts	0	78
test/derivation-sweep-hooks.test.ts	0	69
test/e2e/retrieval-round-trip-budget.test.ts	0	10
test/engine-parity/credential-grant-writes.test.ts	0	126
test/engine-parity/oauth-http.test.ts	0	273
test/engine-parity/oauth-lifecycle.test.ts	0	125
test/engine-parity/oauth-revocation.test.ts	0	159
test/engine-sql-jobs.test.ts	0	97
test/get-job-stats-op.test.ts	0	3
test/helpers/queue-engine-members.ts	0	88
test/helpers/source-members-stub.ts	0	14
test/minion-queue-renewlock-signal.test.ts	0	8
test/oauth-revocation.test.ts	0	59
test/queue-lock-retry.test.ts	0	10
test/queue-probe-cancellation.test.ts	0	1
test/rust-engine-spend-rollback.test.ts	0	91
test/subagent-handler.test.ts	0	3
test/subagent-required-writes.test.ts	0	3
test/submit-queue-state.test.ts	0	9
test/volunteer-context.test.ts	0	15
```

Hub units: src/core/engine-members/embed-stale.ts (1); src/core/engine-members/jobs.ts (66); src/core/engine-members/ledgers.ts (5); src/core/engine-members/persistence.ts (1); src/core/engine.ts (7); src/core/pglite-engine.ts (80); src/core/postgres-engine.ts (80); src/core/rust-engine/member-access.ts (211); src/core/rust-engine/members/content.ts (1); src/core/rust-engine/members/jobs.ts (76); src/core/rust-engine/members/pages.ts (1); src/core/rust-engine/members/persistence.ts (1); src/core/rust-engine/members/records.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (80); src/core/rust-engine/store-members/cli-sources.ts (1); src/core/rust-engine/store-members/effect-worker.ts (6); src/core/rust-engine/store-members/embed-stale-work.ts (1); src/core/rust-engine/store-members/index.ts (2); src/core/rust-engine/store-members/jobs-access-tokens.ts (4); src/core/rust-engine/store-members/jobs-checks.ts (11); src/core/rust-engine/store-members/jobs-health.ts (2); src/core/rust-engine/store-members/jobs-queue.ts (13); src/core/rust-engine/store-members/jobs-spend-log.ts (7); src/core/rust-engine/store-members/jobs-spend.ts (6); src/core/rust-engine/store-members/jobs-status.ts (14); src/core/rust-engine/store-members/jobs-subagent.ts (11); src/core/rust-engine/store-members/jobs.ts (32); src/core/rust-engine/store-members/telemetry.ts (1); src/core/rust-engine/store-members/volunteer-events.ts (3); src/shadow/write-map.ts (31); test/engine-parity/coverage.ts (80); test/engine-parity/cycle-locks.test.ts (1); test/engine-sql-caller-raw-sql-pins.test.ts (19); test/engine-surface-coverage.test.ts (80); test/helpers/postgres-engine-sql-cases.ts (82)

### 6.4: Rust engine job queue, telemetry, notifier and spend log

Depends on: 6.3. Files 71, hub units 271, A1 620, test lines 5998.

```
changelog.d/rust-engine-notifier.md	0	0
docs/architecture/key-files/commit-notifier.md	0	0
scripts/check-schema-error-predicates.ts	0	0
src/commands/jobs-watch.ts	7	0
src/commands/jobs/stats.ts	7	0
src/commands/sweep.ts	1	0
src/core/engine-sql/salience.ts	3	0
src/core/engine-sql/soak-counters.ts	18	0
src/core/minions/admission.ts	1	0
src/core/minions/authorize-legacy.ts	1	0
src/core/minions/budget-meter.ts	41	0
src/core/minions/db-probe.ts	2	0
src/core/minions/delegated-admission.ts	9	0
src/core/minions/delegated-policy.ts	1	0
src/core/minions/delegated-spend.ts	1	0
src/core/minions/global-maintenance-stall.ts	1	0
src/core/minions/idempotency-coalesce.ts	9	0
src/core/minions/job-insight.ts	27	0
src/core/minions/job-list-page.ts	9	0
src/core/minions/lease-pressure-audit.ts	14	0
src/core/minions/no-worker.ts	2	0
src/core/minions/submission-authority.ts	25	0
src/core/minions/terminal-hook.ts	1	0
src/core/minions/tools/read-budget.ts	1	0
src/core/minions/transcript.ts	4	0
src/core/minions/watchdog-attribution.ts	3	0
src/core/minions/worker.ts	31	0
src/core/notifier/nudge.ts	2	0
src/core/notifier/resident.ts	5	0
src/core/notifier/status.ts	4	0
src/core/notifier/store.ts	38	0
src/core/ops/jobs.ts	2	0
src/core/persistence/soak-counters.ts	19	0
src/core/rust-engine/store-members/page-embedding-budget.ts	60	0
src/core/rust-engine/store-members/salience.ts	17	0
src/core/search/telemetry.ts	6	0
src/core/sources-load.ts	9	0
src/core/spend-log.ts	7	0
src/core/sweep.ts	7	0
src/core/synopsis-sweep.ts	9	0
test/db-probe-configuration.test.ts	0	5
test/engine-parity/attested-actor-link.test.ts	0	81
test/engine-parity/delegated-grant.test.ts	0	117
test/engine-parity/dream-cycle-sites.test.ts	0	482
test/engine-parity/entity-card-references.test.ts	0	126
test/engine-parity/jobs-insight.test.ts	0	194
test/engine-parity/jobs-spend.test.ts	0	272
test/engine-parity/jobs-subagent.test.ts	0	577
test/engine-parity/jobs-wake.test.ts	0	820
test/engine-parity/jobs-worker-liveness.test.ts	0	332
test/engine-parity/jobs.test.ts	0	400
test/engine-parity/link-reads.test.ts	0	622
test/engine-parity/notifier-freshness.test.ts	0	166
test/engine-parity/notifier.test.ts	0	157
test/engine-parity/page-embedding-budget.test.ts	0	296
test/engine-parity/read-shared-revision.test.ts	0	87
test/engine-parity/spend-log.test.ts	0	387
test/engine-parity/unrestricted-caller-reads.test.ts	0	123
test/helpers/managed-connector-job-contract.ts	0	6
test/minions-legacy-coalesce.test.ts	0	3
test/minions-submission-authority.test.ts	0	26
test/skillpack-brain-resident-locate-dotdot-folder.test.ts	0	2
test/skillpack-brain-resident-locate.test.ts	0	8
test/sweep.test.ts	0	3
test/transcripts-archive-audience.test.ts	0	3
test/volunteer-events-delivery.test.ts	0	7
test/worker-configuration-release.test.ts	0	14
test/worker-conn-resilience-1720.test.ts	0	3
test/worker-postgres-refusing-9540.test.ts	0	3
test/worker-promote-reconnect.test.ts	0	3
test/worker-vanished-socket-9540.test.ts	0	3
```

Hub units: src/core/engine-members/doctor.ts (1); src/core/engine-members/ledgers.ts (2); src/core/engine-members/persistence.ts (1); src/core/engine.ts (14); src/core/pglite-engine.ts (18); src/core/postgres-engine.ts (18); src/core/rust-engine/member-access.ts (25); src/core/rust-engine/members.ts (2); src/core/rust-engine/members/doctor.ts (1); src/core/rust-engine/members/pages.ts (4); src/core/rust-engine/members/persistence.ts (13); src/core/rust-engine/members/records.ts (2); src/core/rust-engine/owner-ipc/typed-member-classes.ts (18); src/core/rust-engine/store-members/cli-sources.ts (2); src/core/rust-engine/store-members/doctor-checkpoints.ts (1); src/core/rust-engine/store-members/index.ts (1); src/core/rust-engine/store-members/notifier.ts (14); src/core/rust-engine/store-members/op-checkpoint.ts (1); src/core/rust-engine/store-members/sweep-reads.ts (2); src/shadow/write-map.ts (8); test/engine-parity/access-policy.test.ts (22); test/engine-parity/code-eval-salience.test.ts (4); test/engine-parity/coverage.ts (18); test/engine-sql-caller-raw-sql-pins.test.ts (24); test/engine-surface-coverage.test.ts (18); test/helpers/postgres-engine-sql-cases.ts (37)

### 6.5: Rust engine persistence: claims, effects, checkpoints and their callers

Depends on: 6.3. Files 43, hub units 167, A1 782, test lines 2312.

```
src/commands/doctor/checks/topology-recovery-stopped.ts	52	0
src/core/engine-sql/atom-generation.ts	39	0
src/core/engine-sql/generation-activations.ts	106	0
src/core/engine-sql/generation-fence-evidence.ts	60	0
src/core/engine-sql/generation-fence-restore.ts	38	0
src/core/engine-sql/head-blocker.ts	95	0
src/core/engine-sql/sync-pass-pages.ts	70	0
src/core/engine-sql/twin-merge-moves.ts	95	0
src/core/shared-skills/knowledge-guard.ts	14	0
test/access-handover-count-refusals.test.ts	0	94
test/backup-rust-older-format.test.ts	0	74
test/config-request-snapshot.test.ts	0	2
test/e2e/persistence-claim-committed-probe-7649-postgres.test.ts	0	15
test/engine-parity/git-durability-credential.test.ts	0	80
test/engine-parity/managed-restore-federation.test.ts	0	128
test/engine-parity/op-checkpoint.test.ts	0	76
test/engine-parity/page-snapshot-alias.test.ts	0	68
test/get-status-snapshot-op.test.ts	0	8
test/handover-reads-sql-pin.test.ts	0	50
test/harness-recovery-errors.test.ts	0	4
test/large-pages/restore-deferred-retire.test.ts	0	1
test/managed-sync-foreground-priority.test.ts	0	39
test/persistence-binding-memos.test.ts	0	107
test/persistence-claim-members.test.ts	0	75
test/persistence-connector-retry.test.ts	0	39
test/persistence-consumer-scheduling.test.ts	0	86
test/persistence-contextual-embedding.test.ts	0	7
test/persistence-crash-robot.serial.test.ts	0	859
test/persistence-effect-claim-loss.test.ts	0	14
test/persistence-import-cycle.test.ts	0	24
test/persistence-index-lock-reclaim-6932.test.ts	0	1
test/persistence-local-writer-row-first.test.ts	0	55
test/persistence-mode-fail-closed-6482.test.ts	0	25
test/persistence-publication-native.serial.test.ts	0	1
test/persistence-refresh-writer-rust.test.ts	0	50
test/persistence-sync-company.serial.test.ts	0	6
test/persistence-sync-options.serial.test.ts	0	71
test/persistence-transaction-refusals.test.ts	0	76
test/persistence-upkeep-rust-noop.test.ts	0	21
test/persistence-upkeep-sql-pin.test.ts	0	84
test/persistence-withdrawal-retry.test.ts	0	5
test/persistence-write-interrupted.test.ts	0	9
test/put-page-persistence.test.ts	0	7
```

Hub units: src/core/engine-members/persistence.ts (7); src/core/engine-sql/generation-repair.ts (35); src/core/engine.ts (3); src/core/persistence/group-publish.ts (2); src/core/pglite-engine.ts (10); src/core/postgres-engine.ts (10); src/core/rust-engine/member-access.ts (14); src/core/rust-engine/members/pages.ts (5); src/core/rust-engine/members/persistence.ts (5); src/core/rust-engine/owner-ipc/typed-member-classes.ts (10); src/core/rust-engine/store-members/effect-scans.ts (11); src/core/rust-engine/store-members/op-checkpoint.ts (12); src/core/rust-engine/store-members/trust-tier-reads.ts (1); src/shadow/write-map.ts (4); test/engine-parity/coverage.ts (10); test/engine-sql-caller-raw-sql-pins.test.ts (4); test/engine-surface-coverage.test.ts (10); test/helpers/postgres-engine-sql-cases.ts (11); test/refresh-barrier-state-audit.test.ts (3)

### 6.6: Rust engine persistence: claims, effects, checkpoints and their callers

Depends on: 6.5. Files 23, hub units 33, A1 146, test lines 22.

```
.github/workflows/persistence-validation.yml	0	0
changelog.d/rust-engine-collate-persistence-rust.md	0	0
changelog.d/rust-engine-put-recovery.md	0	0
changelog.d/rust-engine-restore-older-format.md	0	0
changelog.d/rust-lane-op-checkpoints.md	0	0
changelog.d/rust-persistence-upkeep.md	0	0
docs/architecture/key-files/core-persistence-continued-2.md	0	0
docs/architecture/key-files/core-persistence-continued.md	0	0
docs/architecture/key-files/core-persistence-facts.md	0	0
docs/architecture/key-files/core-persistence-git.md	0	0
docs/architecture/key-files/core-persistence-graduation.md	0	0
docs/architecture/key-files/core-persistence-request-indexes.md	0	0
docs/architecture/key-files/core-persistence.md	0	0
docs/architecture/key-files/persistence-stalls-continued.md	0	0
docs/architecture/key-files/persistence-stalls.md	0	0
scripts/rust/build-older-format-backup-fixture.ts	60	0
src/commands/access-handover.ts	2	0
src/core/backup/quarantine.ts	1	0
src/core/backup/rust-snapshot.ts	12	0
src/core/backup/snapshot.ts	1	0
src/core/generations/fence-restore.ts	4	0
src/core/minions/handlers/subagent-persistence.ts	42	0
test/backup-cli.serial.test.ts	0	10
```

Hub units: src/core/engine-members/persistence.ts (3); src/core/pglite-engine.ts (3); src/core/postgres-engine.ts (3); src/core/rust-engine/member-access.ts (3); src/core/rust-engine/members/persistence.ts (3); src/core/rust-engine/owner-ipc/typed-member-classes.ts (3); src/core/rust-engine/store-members/derived-generations.ts (3); test/engine-parity/coverage.ts (3); test/engine-surface-coverage.test.ts (3); test/helpers/postgres-engine-sql-cases.ts (6)

### 6.7: Rust engine persistence: claims, effects, checkpoints and their callers

Depends on: 6.4, 6.5. Files 218, hub units 1510, A1 4205, test lines 5615.

```
changelog.d/checkpoint-validation-typed-members.md	0	0
changelog.d/vorflux-l11-sync-identity-share.md	0	0
changelog.d/vorflux-row70-connector-sync-loss.md	0	0
changelog.d/vorflux-row70-github-connector-sync-rust.md	0	0
docs/integrations/embedding-providers.md	0	0
src/core/access/member-facts.ts	2	0
src/core/engine-sql/facts-backstop.ts	30	0
src/core/engine-sql/graduation-drain.ts	74	0
src/core/engine-sql/managed-sync-orphans.ts	257	0
src/core/engine-sql/repair-bookkeeping.ts	157	0
src/core/engine-sql/repair-page-reads.ts	167	0
src/core/engine-sql/trust-write-gate.ts	101	0
src/core/fence-repair/import-step.ts	8	0
src/core/persistence/activation.ts	17	0
src/core/persistence/applied-watermark.ts	22	0
src/core/persistence/atom-maintenance.ts	9	0
src/core/persistence/bounded-reads.ts	35	0
src/core/persistence/capacity-forecast.ts	5	0
src/core/persistence/capacity-snapshot.ts	3	0
src/core/persistence/capacity-view.ts	1	0
src/core/persistence/capture-scrub.ts	3	0
src/core/persistence/compaction-pass.ts	1	0
src/core/persistence/concept-rebuild.ts	29	0
src/core/persistence/config-snapshot.ts	3	0
src/core/persistence/connector-account-mismatch.ts	2	0
src/core/persistence/connector-checkpoint-migration.ts	40	0
src/core/persistence/connector-kind-stop.ts	28	0
src/core/persistence/connector-sync.ts	75	0
src/core/persistence/consumer-diagnostics.ts	3	0
src/core/persistence/consumer-election.ts	28	0
src/core/persistence/consumer-heartbeat.ts	22	0
src/core/persistence/control.ts	7	0
src/core/persistence/deactivation.ts	26	0
src/core/persistence/derived-origin-hold.ts	22	0
src/core/persistence/derived-retirement-hold.ts	1	0
src/core/persistence/detached-pages.ts	2	0
src/core/persistence/diagnostics.ts	13	0
src/core/persistence/drift-conflicts.ts	12	0
src/core/persistence/effect-catchup.ts	1	0
src/core/persistence/effect-facts.ts	13	0
src/core/persistence/effect-recovery-scan.ts	1	0
src/core/persistence/effect-retry.ts	8	0
src/core/persistence/effect-targets.ts	3	0
src/core/persistence/effects.ts	19	0
src/core/persistence/embedding-noop-settle.ts	7	0
src/core/persistence/embedding-settlement.ts	8	0
src/core/persistence/facts-maintenance.ts	1	0
src/core/persistence/file-claims.ts	6	0
src/core/persistence/filesystem-guard.ts	1	0
src/core/persistence/git-door.ts	2	0
src/core/persistence/graduation-custody.ts	4	0
src/core/persistence/graduation-drain.ts	10	0
src/core/persistence/graduation-inventory.ts	20	0
src/core/persistence/graduation-schema.ts	16	0
src/core/persistence/graduation-target.ts	1	0
src/core/persistence/held-reads.ts	7	0
src/core/persistence/import-deferral.ts	2	0
src/core/persistence/import-mutations.ts	7	0
src/core/persistence/import-prepare.ts	1	0
src/core/persistence/import-reads.ts	15	0
src/core/persistence/landing-gaps.ts	4	0
src/core/persistence/legacy-locks.ts	17	0
src/core/persistence/limits.ts	7	0
src/core/persistence/links-preparation.ts	11	0
src/core/persistence/local-client.ts	8	0
src/core/persistence/loop-fact-retirement.ts	6	0
src/core/persistence/managed-sync-orphans.ts	69	0
src/core/persistence/manual-links.ts	13	0
src/core/persistence/memory-mutations.ts	11	0
src/core/persistence/memory-prepare.ts	14	0
src/core/persistence/mirror-read-only.ts	9	0
src/core/persistence/moved-pages.ts	13	0
src/core/persistence/noop-kernel.ts	4	0
src/core/persistence/onboarding.ts	1	0
src/core/persistence/origin-guard.ts	16	0
src/core/persistence/origin-index.ts	10	0
src/core/persistence/origin-twins.ts	4	0
src/core/persistence/orphan-bindings.ts	16	0
src/core/persistence/overwritten-edits.ts	11	0
src/core/persistence/owner-activity.ts	2	0
src/core/persistence/owner-verification.ts	2	0
src/core/persistence/page-append.ts	1	0
src/core/persistence/page-batch.ts	8	0
src/core/persistence/page-mutations.ts	46	0
src/core/persistence/page-prepare.ts	39	0
src/core/persistence/page-purge.ts	65	0
src/core/persistence/pending-import.ts	1	0
src/core/persistence/physical-root.ts	21	0
src/core/persistence/pool-capacity.ts	2	0
src/core/persistence/pre-activation-release.ts	8	0
src/core/persistence/preadmit-cache.ts	32	0
src/core/persistence/prepared-maintenance.ts	1	0
src/core/persistence/preview-approval.ts	5	0
src/core/persistence/provider.ts	22	0
src/core/persistence/receipt-true-up.ts	6	0
src/core/persistence/reconcile-audit.ts	1	0
src/core/persistence/recovery-resolve.ts	3	0
src/core/persistence/refresh-barrier.ts	23	0
src/core/persistence/searchable.ts	1	0
src/core/persistence/segmented-apply.ts	8	0
src/core/persistence/segmented-gate-hold.ts	1	0
src/core/persistence/segmented-mirror-gate.ts	1	0
src/core/persistence/semantic-pages.ts	5	0
src/core/persistence/service.ts	13	0
src/core/persistence/skill-activation.ts	47	0
src/core/persistence/staging.ts	7	0
src/core/persistence/sync-admitted.ts	2	0
src/core/persistence/sync-authority.ts	3	0
src/core/persistence/sync-blocked.ts	2	0
src/core/persistence/sync-concurrent-write.ts	3	0
src/core/persistence/sync-convergence.ts	4	0
src/core/persistence/sync-cursor-key.ts	8	0
src/core/persistence/sync-delete-tombstones.ts	4	0
src/core/persistence/sync-discovery.ts	7	0
src/core/persistence/sync-drain.ts	5	0
src/core/persistence/sync-dry-run-writer.ts	2	0
src/core/persistence/sync-failures.ts	15	0
src/core/persistence/sync-freshness.ts	20	0
src/core/persistence/sync-ghosts.ts	4	0
src/core/persistence/sync-group.ts	2	0
src/core/persistence/sync-idle-skips.ts	2	0
src/core/persistence/sync-lanes.ts	2	0
src/core/persistence/sync-lease.ts	9	0
src/core/persistence/sync-markers.ts	10	0
src/core/persistence/sync-movement.ts	5	0
src/core/persistence/sync-origin.ts	3	0
src/core/persistence/sync-page-fault.ts	11	0
src/core/persistence/sync-pass-apply.ts	4	0
src/core/persistence/sync-pass-carried.ts	3	0
src/core/persistence/sync-pass-confirm.ts	2	0
src/core/persistence/sync-pass-episode.ts	3	0
src/core/persistence/sync-pass-fold.ts	7	0
src/core/persistence/sync-pass-readers.ts	2	0
src/core/persistence/sync-pass-run.ts	28	0
src/core/persistence/sync-pass-status.ts	5	0
src/core/persistence/sync-pass.ts	26	0
src/core/persistence/sync-prescreen.ts	3	0
src/core/persistence/sync-run.ts	26	0
src/core/persistence/sync-screen.ts	2	0
src/core/persistence/sync-slices.ts	3	0
src/core/persistence/sync-slug-mode.ts	4	0
src/core/persistence/sync-status.ts	18	0
src/core/persistence/sync-stop-class.ts	2	0
src/core/persistence/sync-streamed.ts	2	0
src/core/persistence/sync-tail-record.ts	4	0
src/core/persistence/sync-tail.ts	4	0
src/core/persistence/sync-waivers.ts	15	0
src/core/persistence/sync-window.ts	3	0
src/core/persistence/takes-prepare.ts	10	0
src/core/persistence/terminal-failures.ts	20	0
src/core/persistence/topology-clone.ts	28	0
src/core/persistence/topology-locks.ts	25	0
src/core/persistence/topology-transaction.ts	1	0
src/core/persistence/twin-merge.ts	28	0
src/core/persistence/types.ts	2	0
src/core/persistence/valid-time-advisory.ts	1	0
src/core/persistence/worktree-refresh.ts	55	0
src/core/postgres-engine/keyword-statement-timeout.ts	5	0
src/core/restore-target.ts	7	0
src/core/secret-store/restore.ts	3	0
src/core/sync-anchor.ts	16	0
src/core/sync-dispatch-read.ts	7	0
src/core/sync-upstream.ts	4	0
src/core/trust/allow-rules.ts	11	0
test/applied-watermark-7190.test.ts	0	17
test/attendance-retrieval.test.ts	0	6
test/consumer-provably-dead-6650.test.ts	0	5
test/doctor-consumers-without-heartbeat-rust.test.ts	0	17
test/doctor-topology-recovery-stopped.test.ts	0	82
test/e2e/helpers.ts	0	6
test/e2e/persistence-request-indexes-postgres.test.ts	0	62
test/e2e/pooler-inherited-read-only-7183.test.ts	0	7
test/e2e/sync-status-pglite.test.ts	0	2
test/engine-parity/admin-counts.test.ts	0	153
test/engine-parity/connector-sync-stamp.test.ts	0	101
test/engine-parity/database-only-page-checks.test.ts	0	116
test/engine-parity/effect-scans.test.ts	0	121
test/engine-parity/git-holds.test.ts	0	275
test/engine-parity/identity-auto-sweeps.test.ts	0	137
test/engine-parity/identity-finder.test.ts	0	189
test/engine-parity/journal-purge-terminal.test.ts	0	120
test/engine-parity/journal-upkeep-steps.test.ts	0	218
test/engine-parity/managed-recovery-on-rust.test.ts	0	366
test/engine-parity/managed-sync-pass-on-rust.test.ts	0	338
test/engine-parity/mirror-read-only-flag.test.ts	0	42
test/engine-parity/owner-recovery-scans.test.ts	0	164
test/engine-parity/sync-checkpoint-callers.test.ts	0	84
test/engine-parity/sync-stamp.test.ts	0	132
test/engine-parity/takes-prepare.test.ts	0	155
test/engine-parity/topology-named-stop.test.ts	0	124
test/engine-parity/write-request-cancel.test.ts	0	125
test/engine-parity/writer-registration.test.ts	0	79
test/engine-parity/writer-status.test.ts	0	207
test/guard-ownership-lock-order.test.ts	0	65
test/helpers/shadow-seed-fixture.ts	0	32
test/helpers/terminal-sql-compose.ts	0	61
test/large-pages/segmented-switch.test.ts	0	3
test/managed-sync-lanes.test.ts	0	4
test/n3-typed-read-guards.test.ts	0	6
test/persistence-consumer-election.test.ts	0	8
test/persistence-managed-sync.test.ts	0	8
test/persistence-receipt-true-up.test.ts	0	14
test/persistence-status-reads-typed.test.ts	0	64
test/persistence-topology-recovery-unmanaged.test.ts	0	78
test/persistence-topology-stop-consumer.test.ts	0	96
test/raw-sql-skip.test.ts	0	11
test/refresh-write-barrier.test.ts	0	3
test/sync-drain.test.ts	0	3
test/sync-idle-skips-gbra133.test.ts	0	25
test/sync-legacy-sweep-gbra108.test.ts	0	2
test/sync-movement.test.ts	0	3
test/sync-pass-live-6712.serial.test.ts	0	457
test/sync-waivers-chunk.test.ts	0	0
test/terminal-failures-6650.test.ts	0	28
test/transcripts-archive-maintenance.test.ts	0	3
test/typed-preparation-read-members.test.ts	0	7
test/typed-preparation-reads-sweep.test.ts	0	268
test/worktree-refresh-unexpected-throw.test.ts	0	9
```

Hub units: src/core/engine-members/doctor.ts (15); src/core/engine-members/facts-statements.ts (13); src/core/engine-members/fence-projection.ts (1); src/core/engine-members/governance.ts (8); src/core/engine-members/persistence.ts (17); src/core/engine-members/read-statements.ts (25); src/core/engine.ts (44); src/core/pglite-engine.ts (123); src/core/postgres-engine.ts (124); src/core/rust-engine/member-access.ts (124); src/core/rust-engine/members.ts (1); src/core/rust-engine/members/content.ts (13); src/core/rust-engine/members/doctor.ts (9); src/core/rust-engine/members/facts.ts (23); src/core/rust-engine/members/ledgers.ts (23); src/core/rust-engine/members/pages.ts (38); src/core/rust-engine/members/persistence.ts (15); src/core/rust-engine/members/records.ts (2); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/routes.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (123); src/core/rust-engine/store-members/belief-purge.ts (1); src/core/rust-engine/store-members/cli-reads-import.ts (1); src/core/rust-engine/store-members/cli-sources.ts (3); src/core/rust-engine/store-members/concept-rebuild.ts (9); src/core/rust-engine/store-members/doctor-checkpoints.ts (5); src/core/rust-engine/store-members/doctor-persistence.ts (6); src/core/rust-engine/store-members/doctor-terminal.ts (7); src/core/rust-engine/store-members/facts-backstop.ts (2); src/core/rust-engine/store-members/facts-cycle.ts (1); src/core/rust-engine/store-members/facts-purge.ts (9); src/core/rust-engine/store-members/facts-recall.ts (1); src/core/rust-engine/store-members/facts-remember.ts (2); src/core/rust-engine/store-members/facts-repair.ts (1); src/core/rust-engine/store-members/fence-projection.ts (1); src/core/rust-engine/store-members/graduation-catalog.ts (2); src/core/rust-engine/store-members/graduation-drain.ts (9); src/core/rust-engine/store-members/import-members.ts (2); src/core/rust-engine/store-members/index.ts (9); src/core/rust-engine/store-members/managed-sync-orphans.ts (73); src/core/rust-engine/store-members/memory-mutation-reads.ts (4); src/core/rust-engine/store-members/page-purge-sweep.ts (1); src/core/rust-engine/store-members/page-purge.ts (5); src/core/rust-engine/store-members/repair-applies.ts (1); src/core/rust-engine/store-members/repair-bookkeeping.ts (8); src/core/rust-engine/store-members/repair-page-reads.ts (4); src/core/rust-engine/store-members/repair-page-scans.ts (3); src/core/rust-engine/store-members/repair-plan-scans.ts (3); src/core/rust-engine/store-members/source-movement.ts (2); src/core/rust-engine/store-members/sources.ts (3); src/core/rust-engine/store-members/sync-hold-store.ts (3); src/core/rust-engine/store-members/sync-run-reads.ts (2); src/core/rust-engine/store-members/sync-status-reads.ts (16); src/core/rust-engine/store-members/takes-reads.ts (5); src/core/rust-engine/store-members/trust-withdrawals.ts (1); src/core/rust-engine/store-members/trust-write-gate.ts (11); src/core/rust-engine/store-members/twin-merge.ts (6); src/core/rust-engine/store-members/versions.ts (4); src/core/rust-engine/store-members/withdrawal-commit.ts (4); src/shadow/write-map.ts (46); test/engine-parity/collate-engine-sql.test.ts (1); test/engine-parity/coverage.ts (122); test/engine-parity/duplicate-import.test.ts (4); test/engine-parity/harness.ts (1); test/engine-parity/rust-arm.ts (1); test/engine-parity/takes.test.ts (2); test/engine-sql-caller-raw-sql-pins.test.ts (39); test/engine-sql-dynamic-pins-a.test.ts (5); test/engine-sql-dynamic-pins-b.test.ts (36); test/engine-surface-coverage.test.ts (122); test/helpers/postgres-engine-sql-cases.ts (132); test/ns-read-move-parity.test.ts (1); test/persistence-consumer-scheduling.test.ts (1); test/refresh-barrier-state-audit.test.ts (20); test/remote-read-floor.test.ts (4)

### 6.8: Rust engine doctor checks

Depends on: PR-8, 6.7. Files 197, hub units 1711, A1 3828, test lines 3933.

```
behavior-changes.d/doctor_missing_store_rust.md	0	0
changelog.d/doctor-drift-rust.md	0	0
changelog.d/doctor-missing-store-rust.md	0	0
changelog.d/rust-engine-doctor-purge-losses-rust.md	0	0
changelog.d/rust-engine-doctor-purge-parity-rust.md	0	0
changelog.d/rust-engine-fence-generations.md	0	0
changelog.d/rust-engine-key-tag-registry.md	0	0
changelog.d/vorflux-l11-stamp-connectors.md	0	0
docs/architecture/key-files/doctor-alert.md	0	0
docs/architecture/key-files/generations.md	0	0
rust/crates/gbrain-store/tests/facts_doctor.rs	0	0
src/commands/doctor/budget.ts	17	0
src/commands/doctor/capacity-memo.ts	1	0
src/commands/doctor/checks/access-lineage.ts	2	0
src/commands/doctor/checks/access-pages-read-by-nobody.ts	10	0
src/commands/doctor/checks/access-reach.ts	1	0
src/commands/doctor/checks/agent-session-facts.ts	2	0
src/commands/doctor/checks/atom-body-recheck.ts	7	0
src/commands/doctor/checks/atom-fence-rows.ts	2	0
src/commands/doctor/checks/atom-retirements.ts	6	0
src/commands/doctor/checks/attest-read-access.ts	1	0
src/commands/doctor/checks/calibration.ts	32	0
src/commands/doctor/checks/captured-facts.ts	2	0
src/commands/doctor/checks/connectors.ts	2	0
src/commands/doctor/checks/consolidation-cycle.ts	1	0
src/commands/doctor/checks/content-quality.ts	38	0
src/commands/doctor/checks/conversation-outcomes.ts	5	0
src/commands/doctor/checks/coordination-lock.ts	1	0
src/commands/doctor/checks/core-health.ts	26	0
src/commands/doctor/checks/core-memory.ts	1	0
src/commands/doctor/checks/data-integrity.ts	5	0
src/commands/doctor/checks/database-encoding.ts	2	0
src/commands/doctor/checks/db-ahead-of-git.ts	2	0
src/commands/doctor/checks/db-connection.ts	1	0
src/commands/doctor/checks/default-source-path.ts	6	0
src/commands/doctor/checks/derivation-pricing.ts	1	0
src/commands/doctor/checks/derivation-purge-sweeps.ts	1	0
src/commands/doctor/checks/edge-validity.ts	5	0
src/commands/doctor/checks/embed-backfill-stalled.ts	4	0
src/commands/doctor/checks/embedding-health.ts	21	0
src/commands/doctor/checks/embedding-identity.ts	2	0
src/commands/doctor/checks/embedding-plane.ts	1	0
src/commands/doctor/checks/engine-fit.ts	25	0
src/commands/doctor/checks/extraction-input.ts	2	0
src/commands/doctor/checks/extraction-sync.ts	13	0
src/commands/doctor/checks/extractor-facts.ts	2	0
src/commands/doctor/checks/facts-pages.ts	1	0
src/commands/doctor/checks/facts-redaction-marker.ts	1	0
src/commands/doctor/checks/fence-integrity.ts	3	0
src/commands/doctor/checks/folder-access.ts	4	0
src/commands/doctor/checks/foreign-writers.ts	2	0
src/commands/doctor/checks/frontmatter-hook.ts	1	0
src/commands/doctor/checks/frontmatter-keys.ts	2	0
src/commands/doctor/checks/function-search-path.ts	3	0
src/commands/doctor/checks/generations.ts	4	0
src/commands/doctor/checks/git-convergence.ts	3	0
src/commands/doctor/checks/git-holds.ts	9	0
src/commands/doctor/checks/git-index-lag.ts	1	0
src/commands/doctor/checks/global-maintenance-timeouts.ts	2	0
src/commands/doctor/checks/google-api-access.ts	1	0
src/commands/doctor/checks/google-calendar.ts	1	0
src/commands/doctor/checks/grant-new-ops.ts	2	0
src/commands/doctor/checks/graph-embedding.ts	10	0
src/commands/doctor/checks/graph-health.ts	6	0
src/commands/doctor/checks/guard-ledger-checks.ts	2	0
src/commands/doctor/checks/guest-source.ts	2	0
src/commands/doctor/checks/image-embedding-coverage.ts	2	0
src/commands/doctor/checks/knowledge-health.ts	8	0
src/commands/doctor/checks/landing-gaps.ts	1	0
src/commands/doctor/checks/legacy-job-authority.ts	10	0
src/commands/doctor/checks/legacy-token-grants.ts	1	0
src/commands/doctor/checks/local-audits.ts	1	0
src/commands/doctor/checks/local-edit-adoptions.ts	5	0
src/commands/doctor/checks/loop-facts.ts	2	0
src/commands/doctor/checks/maintenance-drift.ts	6	0
src/commands/doctor/checks/managed-guard.ts	3	0
src/commands/doctor/checks/managed-sync-convergence.ts	1	0
src/commands/doctor/checks/mcp-request-log.ts	5	0
src/commands/doctor/checks/member-access.ts	6	0
src/commands/doctor/checks/memory-writeback.ts	19	0
src/commands/doctor/checks/missing-recorded-files.ts	2	0
src/commands/doctor/checks/ontology-facts.ts	2	0
src/commands/doctor/checks/orphan-bindings.ts	6	0
src/commands/doctor/checks/outside-content-fences.ts	7	0
src/commands/doctor/checks/overwritten-edits.ts	2	0
src/commands/doctor/checks/owner-host-stale.ts	19	0
src/commands/doctor/checks/parked-effects.ts	3	0
src/commands/doctor/checks/persistence-capacity.ts	5	0
src/commands/doctor/checks/persistence-compaction.ts	2	0
src/commands/doctor/checks/persistence-consumers.ts	2	0
src/commands/doctor/checks/persistence-requests.ts	10	0
src/commands/doctor/checks/planner-stats.ts	2	0
src/commands/doctor/checks/privacy-label-ignored.ts	62	0
src/commands/doctor/checks/purge-mirror.ts	1	0
src/commands/doctor/checks/purged-page-facts.ts	2	0
src/commands/doctor/checks/queue-assets.ts	8	0
src/commands/doctor/checks/queue-jobs.ts	12	0
src/commands/doctor/checks/routing-federation.ts	12	0
src/commands/doctor/checks/rows-behind.ts	2	0
src/commands/doctor/checks/runtime-build-skew.ts	1	0
src/commands/doctor/checks/safe-index.ts	2	0
src/commands/doctor/checks/schema-function-bodies.ts	2	0
src/commands/doctor/checks/schema-health.ts	38	0
src/commands/doctor/checks/shared-agent-access.ts	14	0
src/commands/doctor/checks/slug-collisions.ts	1	0
src/commands/doctor/checks/slug-path-mismatch.ts	1	0
src/commands/doctor/checks/stale-embedding-effects.ts	2	0
src/commands/doctor/checks/storage-manifest.ts	2	0
src/commands/doctor/checks/strict-facts-outside-git.ts	1	0
src/commands/doctor/checks/supervisor-health.ts	10	0
src/commands/doctor/checks/sync-failures.ts	1	0
src/commands/doctor/checks/timeline-history.ts	1	0
src/commands/doctor/checks/transcript-archive.ts	2	0
src/commands/doctor/checks/transcript-secrets.ts	1	0
src/commands/doctor/checks/trust-release-unpreviewed.ts	1	0
src/commands/doctor/checks/trust-sources-unclaimed.ts	2	0
src/commands/doctor/checks/unbound-source.ts	1	0
src/commands/doctor/checks/uncommitted-sync-deletions.ts	2	0
src/commands/doctor/checks/unindexed-files.ts	1	0
src/commands/doctor/checks/unlinked-facts.ts	10	0
src/commands/doctor/checks/unscoped-multi-user-token.ts	2	0
src/commands/doctor/checks/unwithdrawn-facts.ts	2	0
src/commands/doctor/checks/vector-coverage.ts	4	0
src/commands/doctor/checks/verbs-reflex.ts	5	0
src/commands/doctor/checks/wakeshift.ts	7	0
src/commands/doctor/checks/writer-version.ts	1	0
src/commands/doctor/last-known.ts	3	0
src/commands/doctor/registry.ts	15	0
src/commands/doctor/report-remote.ts	32	0
src/commands/doctor/schema-pack-checks.ts	5	0
src/commands/doctor/skill-checks.ts	8	0
src/core/core-memory.ts	20	0
src/core/doctor-categories.ts	2	0
src/core/doctor-priority.ts	1	0
src/core/engine-sql/atom-backlog.ts	518	0
src/core/engine-sql/doctor-acc-members.ts	2	0
src/core/engine-sql/doctor-brain.ts	33	0
src/core/engine-sql/doctor-derived.ts	206	0
src/core/engine-sql/doctor-facts-trust.ts	11	0
src/core/engine-sql/doctor-pages.ts	61	0
src/core/engine-sql/doctor-sync.ts	8	0
src/core/engine-sql/doctor-terminal.ts	49	0
src/core/engine-sql/fact-relink-attempts.ts	54	0
src/core/engine-sql/facts-conversation.ts	417	0
src/core/engine-sql/remediation-records.ts	58	0
src/core/extract/rollup-writer.ts	10	0
src/core/facts/conversation-memo.ts	24	0
src/core/facts/embedding-identity.ts	10	0
src/core/persistence/coordination-lock.ts	0	0
src/core/repair/orphan-children.ts	10	0
src/core/shared-skills/adopted-packs.ts	4	0
test/doctor-acc-sql.test.ts	0	174
test/doctor-alert-cli-w4.serial.test.ts	0	142
test/doctor-bound-unknown-7145.test.ts	0	19
test/doctor-brain-sql.test.ts	0	34
test/doctor-early-stop-golden.serial.test.ts	0	10
test/doctor-embedding-backlog.test.ts	0	38
test/doctor-embedding-plane-disagreement.test.ts	0	1
test/doctor-engine-fit.serial.test.ts	0	15
test/doctor-entry-deadline-6803.test.ts	0	51
test/doctor-facts-trust-sql.test.ts	0	113
test/doctor-fix.test.ts	0	2
test/doctor-git-convergence-mirror-gst2634.test.ts	0	17
test/doctor-managed-sync-backlog-6763.test.ts	0	1
test/doctor-owner-only-triggers-role.test.ts	0	73
test/doctor-pages-sql.test.ts	0	142
test/doctor-persistence-sql.test.ts	0	78
test/doctor-probe-error-not-ok-9924.test.ts	0	3
test/doctor-reads-sql.test.ts	0	87
test/doctor-routing-skill-pack-source.test.ts	0	11
test/doctor-runtime-build-skew.test.ts	0	9
test/doctor-schema-pack-checks.test.ts	0	8
test/doctor-source-config-shape.test.ts	0	2
test/doctor-sources-sql.test.ts	0	118
test/doctor-supervisor-singleton-pidfile.test.ts	0	26
test/doctor-sync-consolidation.test.ts	0	10
test/doctor-sync-freshness-skill-pack-6076.test.ts	0	7
test/doctor-sync-policy.test.ts	0	8
test/doctor-sync-sql.test.ts	0	120
test/doctor-terminal-sql.test.ts	0	35
test/doctor-tier-6696.test.ts	0	14
test/doctor-trust-release-unpreviewed-fields.test.ts	0	2
test/doctor-volunteer-channels.test.ts	0	9
test/doctor-wedged-queue.test.ts	0	3
test/e2e/doctor-ops-tier-postgres.test.ts	0	8
test/engine-parity/doctor-acc.test.ts	0	347
test/engine-parity/doctor-brain.test.ts	0	120
test/engine-parity/doctor-checkpoints.test.ts	0	142
test/engine-parity/doctor-join-checks.test.ts	0	295
test/engine-parity/doctor-pages.test.ts	0	410
test/engine-parity/doctor-sync.test.ts	0	39
test/engine-parity/managed-claims-on-rust.test.ts	0	310
test/engine-parity/persistence-binding-reads.test.ts	0	137
test/extract-explain.test.ts	0	11
test/link-preparation-alias-race.test.ts	0	59
test/link-preparation-shared-index.test.ts	0	3
test/outside-content-fences-rust-counts.test.ts	0	41
```

Hub units: src/core/engine-members/decide.ts (1); src/core/engine-members/doctor-tallies.ts (2); src/core/engine-members/doctor.ts (131); src/core/engine-members/facts-statements.ts (21); src/core/engine-members/read-statements.ts (6); src/core/engine.ts (3); src/core/pglite-engine.ts (164); src/core/postgres-engine.ts (164); src/core/rust-engine/member-access.ts (163); src/core/rust-engine/members/content.ts (32); src/core/rust-engine/members/doctor.ts (104); src/core/rust-engine/members/facts.ts (21); src/core/rust-engine/members/ledgers.ts (4); src/core/rust-engine/members/pages.ts (3); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (165); src/core/rust-engine/store-members/calibration-profiles.ts (1); src/core/rust-engine/store-members/doctor-acc.ts (31); src/core/rust-engine/store-members/doctor-brain.ts (9); src/core/rust-engine/store-members/doctor-checkpoints.ts (7); src/core/rust-engine/store-members/doctor-derived.ts (35); src/core/rust-engine/store-members/doctor-facts-trust.ts (5); src/core/rust-engine/store-members/doctor-join.ts (2); src/core/rust-engine/store-members/doctor-pages.ts (18); src/core/rust-engine/store-members/doctor-persistence.ts (28); src/core/rust-engine/store-members/doctor-search.ts (10); src/core/rust-engine/store-members/doctor-sources.ts (6); src/core/rust-engine/store-members/doctor-sync.ts (4); src/core/rust-engine/store-members/doctor-tallies.ts (5); src/core/rust-engine/store-members/embedding-catalog.ts (4); src/core/rust-engine/store-members/extract-bookkeeping.ts (8); src/core/rust-engine/store-members/fact-relink-attempts.ts (5); src/core/rust-engine/store-members/facts-conversation.ts (4); src/core/rust-engine/store-members/facts-doctor.ts (13); src/core/rust-engine/store-members/facts-trust-reads.ts (5); src/core/rust-engine/store-members/facts-write-path.ts (1); src/core/rust-engine/store-members/index.ts (6); src/core/rust-engine/store-members/repair-page-reads.ts (3); src/core/rust-engine/store-members/takes-reads.ts (2); src/shadow/write-map.ts (9); test/collate-core-memory.test.ts (1); test/doctor.test.ts (2); test/engine-parity/code-eval-salience.test.ts (1); test/engine-parity/coverage.ts (164); test/engine-parity/stats.test.ts (1); test/engine-sql-caller-raw-sql-pins.test.ts (4); test/engine-surface-coverage.test.ts (164); test/helpers/postgres-engine-sql-cases.ts (166); test/refresh-barrier-state-audit.test.ts (2)

### 7.1: Rust engine facts, fences and fact embeddings

Depends on: 6.8. Files 40, hub units 897, A1 899, test lines 3642.

```
changelog.d/lineage-fact-reads-rust.md	0	0
changelog.d/rust-lane-quote-tier-reads.md	0	0
docs/architecture/key-files/graph-and-facts.md	0	0
rust/crates/gbrain-store/tests/facts_quote.rs	0	0
src/commands/extract-conversation-facts.ts	6	0
src/core/apple-contacts/person-facts.ts	3	0
src/core/cycle/extract-facts.ts	26	0
src/core/eligibility/fence-overlay.ts	0	0
src/core/embed-facts.ts	30	0
src/core/facts/reconcile-watermark.ts	10	0
src/core/generations/adapters/extracted-facts.ts	5	0
src/core/rust-engine/store-members/facts-quoted.ts	23	0
test/conversation-facts-keyset-6500.test.ts	0	1
test/conversation-facts-managed.test.ts	0	6
test/engine-parity/access-member-reads.test.ts	0	161
test/engine-parity/access-sort-order.test.ts	0	173
test/engine-parity/fact-future-order.test.ts	0	47
test/engine-parity/fact-insert-guard.test.ts	0	123
test/engine-parity/fact-page-delete.test.ts	0	78
test/engine-parity/fact-pool-widening.test.ts	0	86
test/engine-parity/fact-recall-pool-widening.test.ts	0	111
test/engine-parity/fact-relink-attempts.test.ts	0	91
test/engine-parity/fact-relink-writes.test.ts	0	195
test/engine-parity/fact-trajectory-widening.test.ts	0	86
test/engine-parity/facts-conversation-sites.test.ts	0	743
test/engine-parity/facts-cycle.test.ts	0	345
test/engine-parity/facts.test.ts	0	151
test/engine-parity/owner-lineage-plain-fact-forms.test.ts	0	95
test/engine-parity/sync-status-reads.test.ts	0	392
test/engine-sql-fact-relink-attempts.test.ts	0	90
test/engine-sql-fact-relink-writes.test.ts	0	58
test/extract-facts-fence-failure-health-8758.test.ts	0	4
test/fact-fence-adoption-exits.test.ts	0	1
test/facts-block-history-gbra574.test.ts	0	1
test/facts-conversation-sites-sql-pin.test.ts	0	211
test/facts-meta-cache.test.ts	0	15
test/fence-hold-surfaces.test.ts	0	17
test/pathological/g6-fence-only-writers.test.ts	0	1
test/persistence-mode-reader-guard.test.ts	0	1
test/sync-fence-trend-sequence-order.test.ts	0	49
```

Hub units: src/core/engine-members/facts-statements.ts (84); src/core/pglite-engine.ts (84); src/core/postgres-engine.ts (84); src/core/rust-engine/member-access.ts (84); src/core/rust-engine/members/facts.ts (84); src/core/rust-engine/owner-ipc/typed-member-classes.ts (84); src/core/rust-engine/store-members/embedding-catalog.ts (4); src/core/rust-engine/store-members/fact-relink-writes.ts (5); src/core/rust-engine/store-members/facts-conversation.ts (28); src/core/rust-engine/store-members/facts-cycle-fence.ts (11); src/core/rust-engine/store-members/facts-cycle.ts (7); src/core/rust-engine/store-members/facts-held.ts (20); src/core/rust-engine/store-members/facts-phantom.ts (2); src/core/rust-engine/store-members/facts-purge.ts (4); src/core/rust-engine/store-members/facts-recall.ts (4); src/core/rust-engine/store-members/facts-rest.ts (9); src/core/rust-engine/store-members/facts-write-path.ts (1); src/core/rust-engine/store-members/index.ts (5); src/shadow/write-map.ts (28); test/engine-parity/collate-engine-sql.test.ts (2); test/engine-parity/coverage.ts (84); test/engine-sql-caller-raw-sql-pins.test.ts (4); test/engine-surface-coverage.test.ts (84); test/helpers/postgres-engine-sql-cases.ts (88); test/remote-read-floor.test.ts (2); test/rust-owner-ipc-confirming-reads.test.ts (1)

### 7.2: Rust engine facts, fences and fact embeddings

Depends on: 7.1. Files 75, hub units 585, A1 1212, test lines 3188.

```
changelog.d/rust-engine-page-fence-writes.md	0	0
changelog.d/rust-lane-saved-facts-match.md	0	0
changelog.d/unfenced-facts-parity.md	0	0
rust/docs/store/facts.md	0	0
src/core/eligibility/generation.ts	13	0
src/core/engine-sql/fact-text-repair.ts	89	0
src/core/engine-sql/fence-census.ts	2	0
src/core/engine-sql/label-repair-reads.ts	64	0
src/core/engine-sql/lost-fence-reads.ts	72	0
src/core/engine-sql/version-prune.ts	58	0
src/core/facts/absorb-log.ts	1	0
src/core/facts/backstop.ts	1	0
src/core/facts/bulk-days.ts	2	0
src/core/facts/capture-dedup.ts	5	0
src/core/facts/claim-conflicts.ts	3	0
src/core/facts/contested-claims.ts	5	0
src/core/facts/conversation-entity-hints.ts	3	0
src/core/facts/conversation-incremental.ts	1	0
src/core/facts/conversation-relink-carry.ts	8	0
src/core/facts/conversation-relink.ts	21	0
src/core/facts/dead-absorb-retry.ts	4	0
src/core/facts/drain.ts	4	0
src/core/facts/facts-home.ts	5	0
src/core/facts/fence-fact-append.ts	7	0
src/core/facts/fence-write.ts	2	0
src/core/facts/file-body-guard.ts	1	0
src/core/facts/fts-index.ts	2	0
src/core/facts/gone-page-facts.ts	2	0
src/core/facts/held-fact-move.ts	36	0
src/core/facts/meta-hook.ts	4	0
src/core/facts/proposal-review.ts	3	0
src/core/facts/relink-publish.ts	19	0
src/core/facts/relink.ts	6	0
src/core/facts/retire.ts	1	0
src/core/facts/similar-active.ts	3	0
src/core/facts/single-prepare.ts	18	0
src/core/facts/slot-tagging.ts	2	0
src/core/facts/subject-infer.ts	1	0
src/core/facts/unfenced-facts.ts	11	0
src/core/facts/write-single.ts	4	0
src/core/facts/writeback-audience.ts	7	0
src/core/facts/writeback-settings.ts	5	0
src/core/generations/fence-evidence.ts	5	0
src/core/generations/fence.ts	16	0
src/core/ops/facts.ts	6	0
src/core/rust-engine/store-members/facts-forget.ts	30	0
src/core/search/evidence-date.ts	26	0
src/core/search/facts-arm.ts	45	0
src/core/statement-deadline.ts	11	0
src/core/trust/fence-append.ts	4	0
test/claim-conflicts.test.ts	0	5
test/doctor-typed-reads-deadline.test.ts	0	8
test/doctor-typed-reads-stall.test.ts	0	8
test/engine-parity/derivation-inputs.test.ts	0	128
test/engine-parity/doctor-fence-census.test.ts	0	181
test/engine-parity/fact-provenance.test.ts	0	78
test/engine-parity/facts-arm-query-strict.test.ts	0	120
test/engine-parity/facts-cycle-sites.test.ts	0	408
test/engine-parity/facts-doctor.test.ts	0	413
test/engine-parity/page-fence-writes.test.ts	0	237
test/engine-parity/trust-fence.test.ts	0	350
test/engine-sql-fact-cache-watermark.test.ts	0	126
test/engine-sql-held-take-rows-golden.test.ts	0	95
test/facts-cycle-sites-sql-pin.test.ts	0	329
test/facts-relink-attempts-probe.test.ts	0	67
test/facts-write-path-failures.test.ts	0	25
test/fence-census-sql.test.ts	0	131
test/pathological/d9-dream-summary-overwrite.test.ts	0	6
test/pathological/dream-reverse-write-fixture.ts	0	6
test/query-facts-arm-refusal.test.ts	0	80
test/rust-fence-holds.test.ts	0	75
test/search-saved-facts-match.test.ts	0	1
test/search-transcript-quote-coverage.test.ts	0	2
test/search-transcript-quote-followups.test.ts	0	2
test/search/transcript-quote.test.ts	0	1
```

Hub units: src/core/engine-members/doctor.ts (1); src/core/engine-members/facts-statements.ts (30); src/core/engine-members/fence-projection.ts (2); src/core/engine-members/governance.ts (2); src/core/engine-members/persistence.ts (7); src/core/engine.ts (10); src/core/pglite-engine.ts (52); src/core/postgres-engine.ts (52); src/core/rust-engine/member-access.ts (54); src/core/rust-engine/members/content.ts (1); src/core/rust-engine/members/doctor.ts (1); src/core/rust-engine/members/facts.ts (34); src/core/rust-engine/members/pages.ts (9); src/core/rust-engine/members/persistence.ts (7); src/core/rust-engine/owner-ipc/typed-member-classes.ts (52); src/core/rust-engine/store-members/derived-generations.ts (4); src/core/rust-engine/store-members/facts-purge.ts (9); src/core/rust-engine/store-members/facts-remember.ts (11); src/core/rust-engine/store-members/facts-repair.ts (6); src/core/rust-engine/store-members/facts-trust-reads.ts (1); src/core/rust-engine/store-members/facts-trust.ts (2); src/core/rust-engine/store-members/facts-write-path.ts (14); src/core/rust-engine/store-members/fence-census.ts (1); src/core/rust-engine/store-members/fence-holds.ts (4); src/core/rust-engine/store-members/fence-projection.ts (2); src/core/rust-engine/store-members/index.ts (2); src/core/rust-engine/store-members/lost-fence-reads.ts (12); src/core/rust-engine/store-members/trust-fence.ts (3); src/core/rust-engine/store-members/trust-withdrawals.ts (2); src/core/rust-engine/store-members/versions.ts (1); src/shadow/write-map.ts (11); test/engine-parity/access-policy.test.ts (1); test/engine-parity/coverage.ts (52); test/engine-parity/segmented-rewrite.test.ts (15); test/engine-surface-coverage.test.ts (52); test/helpers/postgres-engine-sql-cases.ts (59); test/refresh-barrier-state-audit.test.ts (4); test/remote-read-floor.test.ts (3)

### 7.3: Rust engine page, fact, belief and retention purge

Depends on: 7.2. Files 74, hub units 342, A1 1048, test lines 5574.

```
behavior-changes.d/purge_receipt_items_byte_order.md	0	0
changelog.d/page-purge-refusal-by-name.md	0	0
changelog.d/rust-belief-purge.md	0	0
changelog.d/rust-derivation-purge-record.md	0	0
changelog.d/rust-engine-purge-epoch-reads-rust.md	0	0
changelog.d/rust-engine-purge-ledger-sites.md	0	0
changelog.d/rust-engine-purge-receipt-e2e.md	0	0
changelog.d/rust-fact-purge-receipt-probes.md	0	0
changelog.d/rust-fact-purge-receipt-stores.md	0	0
changelog.d/rust-fact-purge-stop-list.md	0	0
changelog.d/rust-lane-purge-sweep.md	0	0
changelog.d/rust-page-purge-holds.md	0	0
changelog.d/rust-page-purge-journal.md	0	0
changelog.d/rust-page-purge-reads.md	0	0
changelog.d/rust-page-purge-scrubs.md	0	0
changelog.d/rust-page-purge-sweep.md	0	0
changelog.d/rust-purge-receipt-probe-bounds.md	0	0
changelog.d/rust-purge-receipt-reads.md	0	0
changelog.d/rust-purge-receipt-store-probes.md	0	0
changelog.d/vorflux-purge-slug-holds-rust.md	0	0
docs/architecture/key-files/engines-2-purge.md	0	0
docs/architecture/key-files/memory-purge-continued.md	0	0
docs/architecture/key-files/memory-purge.md	0	0
src/core/belief/purge-mirror.ts	32	0
src/core/deletion-inventory.ts	119	0
src/core/destructive-guard.ts	32	0
src/core/engine-sql/facts-purge-plan.ts	17	0
src/core/engine-sql/facts-purge.ts	4	0
src/core/engine-sql/purge-verify.ts	169	0
src/core/facts/purge-overlay.ts	2	0
src/core/facts/purge-plan-statements.ts	2	0
src/core/facts/purge-reasons.ts	9	0
src/core/facts/purge-verify.ts	56	0
src/core/ops/purge.ts	6	0
src/core/persistence/purge-deleted.ts	15	0
src/core/persistence/purge-parks.ts	14	0
src/core/persistence/purged-intent.ts	1	0
src/core/persistence/sync-held-deletions.ts	2	0
src/core/repair/purged-change-reasons.ts	9	0
src/core/repair/purged-page-facts.ts	6	0
src/core/rust-engine/store-members/facts-holding-purges.ts	14	0
src/core/rust-engine/store-members/facts-purge-journal.ts	17	0
src/core/rust-engine/store-members/facts-purge-probe.ts	16	0
src/core/rust-engine/store-members/facts-purge-receipt.ts	36	0
src/core/rust-engine/store-members/facts-purge-tx.ts	113	0
src/core/uncommitted-deletions.ts	2	0
test/belief-purge-ledger-sql-pin.test.ts	0	94
test/deletion-inventory.test.ts	0	44
test/e2e/function-search-path-postgres.test.ts	0	3
test/engine-parity/derivation-purge-record.test.ts	0	195
test/engine-parity/derivation-sweep.test.ts	0	228
test/engine-parity/fact-purge-ledger.test.ts	0	165
test/engine-parity/facts-purge.test.ts	0	952
test/engine-parity/holding-page-purges.test.ts	0	132
test/engine-parity/page-purge-journal.test.ts	0	355
test/engine-parity/page-purge-reads.test.ts	0	453
test/engine-parity/page-purge-scrubs.test.ts	0	108
test/engine-parity/page-purge-sweep.test.ts	0	455
test/engine-parity/page-purge.test.ts	0	102
test/engine-parity/purge-dry-run.test.ts	0	185
test/engine-parity/purge-receipt-members.test.ts	0	66
test/engine-parity/purge-verify.test.ts	0	122
test/engine-parity/purge-writes.test.ts	0	145
test/engine-parity/take-purge-ledger.test.ts	0	154
test/engine-parity/take-purge-loop-mute-keys.test.ts	0	79
test/engine-parity/take-purge-overlay.test.ts	0	97
test/engine-parity/volunteer-events.test.ts	0	180
test/fact-purge-sites-sql-pin.test.ts	0	360
test/facts-purge-sites-sql-pin.test.ts	0	442
test/purge-probe-statement-deadline.test.ts	0	89
test/purge-slug-stores-rust-secret-counts.test.ts	0	36
test/rust-engine-spelling-probe-purge.test.ts	0	93
test/rust-purge-receipt-relations.test.ts	0	48
test/segmented-purge-writes-sql-pin.test.ts	0	68
```

Hub units: src/core/engine-members/facts-statements.ts (9); src/core/engine-members/governance.ts (4); src/core/engine-members/ledgers.ts (2); src/core/engine.ts (5); src/core/pglite-engine.ts (20); src/core/postgres-engine.ts (20); src/core/rust-engine/member-access.ts (70); src/core/rust-engine/members/content.ts (2); src/core/rust-engine/members/facts.ts (13); src/core/rust-engine/members/ledgers.ts (2); src/core/rust-engine/members/pages.ts (3); src/core/rust-engine/owner-ipc/confirming-reads.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (20); src/core/rust-engine/store-members/belief-purge.ts (5); src/core/rust-engine/store-members/cli-sources.ts (2); src/core/rust-engine/store-members/facts-purge.ts (11); src/core/rust-engine/store-members/facts-repair.ts (2); src/core/rust-engine/store-members/index.ts (5); src/core/rust-engine/store-members/page-purge-sweep.ts (3); src/core/rust-engine/store-members/purge-effects.ts (2); src/core/rust-engine/store-members/purge-plan.ts (52); src/core/rust-engine/store-members/repair-applies.ts (3); src/core/rust-engine/store-members/repair-page-scans.ts (1); src/core/rust-engine/store-members/source-archive.ts (4); src/core/rust-engine/store-members/trust-withdrawals.ts (1); src/core/rust-engine/store-members/versions.ts (2); src/shadow/write-map.ts (8); test/engine-parity/coverage.ts (19); test/engine-parity/fact-purge-commit.test.ts (11); test/engine-surface-coverage.test.ts (19); test/helpers/postgres-engine-sql-cases.ts (21)

### 7.4: Rust engine repair plans and repairs

Depends on: 7.3. Files 36, hub units 690, A1 765, test lines 4960.

```
changelog.d/rust-wedged-reservation-repair.md	0	0
docs/architecture/key-files/core-fence-repair.md	0	0
rust/docs/store/repair-fences.md	0	0
src/core/attendance-repair.ts	7	0
src/core/engine-sql/repair-busy.ts	31	0
src/core/fence-repair/attempts.ts	6	0
src/core/fence-repair/hold-fix.ts	14	0
src/core/fence-repair/repair-io.ts	3	0
src/core/fence-repair/uncommitted.ts	6	0
src/core/generations/repair.ts	19	0
src/core/link-source-check-repair.ts	7	0
src/core/persistence/file-repair.ts	22	0
src/core/persistence/repair-busy.ts	6	0
src/core/remediation/context.ts	5	0
src/core/remediation/run.ts	22	0
src/core/remediation/types.ts	2	0
src/core/rust-engine/store-members/label-line.ts	47	0
test/attendance-repair.test.ts	0	2
test/doctor-purged-page-facts-count.test.ts	0	9
test/engine-parity/connect-gate.test.ts	0	143
test/engine-parity/doctor-persistence.test.ts	0	387
test/engine-parity/entity-identities.test.ts	0	393
test/engine-parity/facts-unique-violation.test.ts	0	87
test/engine-parity/held-fence-cells.test.ts	0	220
test/engine-parity/jobs-checks.test.ts	0	531
test/engine-parity/jobs-status.test.ts	0	514
test/engine-parity/ontology-repair-sites.test.ts	0	181
test/engine-parity/page-repair-writes.test.ts	0	167
test/engine-parity/purge-gazetteer.test.ts	0	75
test/engine-parity/purge-plan.test.ts	0	314
test/engine-parity/repair-fence-records.test.ts	0	132
test/facts-repair-sites-sql-pin.test.ts	0	323
test/refusal-swallow-sites-sql-pin.test.ts	0	114
test/rust-engine-store-errors.test.ts	0	72
test/sync-fence-trend-open-9646.test.ts	0	4
test/visibility-repair-scale.test.ts	0	16
```

Hub units: src/core/engine-members/doctor.ts (2); src/core/engine-members/facts-statements.ts (45); src/core/engine-members/jobs.ts (1); src/core/engine-members/persistence.ts (6); src/core/engine.ts (2); src/core/pglite-engine.ts (56); src/core/postgres-engine.ts (56); src/core/rust-engine/member-access.ts (56); src/core/rust-engine/members/content.ts (1); src/core/rust-engine/members/facts.ts (46); src/core/rust-engine/members/jobs.ts (1); src/core/rust-engine/members/ledgers.ts (1); src/core/rust-engine/members/pages.ts (1); src/core/rust-engine/members/persistence.ts (6); src/core/rust-engine/owner-ipc/typed-member-classes.ts (56); src/core/rust-engine/store-members/derived-generations.ts (4); src/core/rust-engine/store-members/fact-text-repair.ts (10); src/core/rust-engine/store-members/facts-remember.ts (1); src/core/rust-engine/store-members/facts-repair.ts (24); src/core/rust-engine/store-members/fence-repair-records.ts (3); src/core/rust-engine/store-members/git-holds.ts (1); src/core/rust-engine/store-members/index.ts (3); src/core/rust-engine/store-members/label-repair-reads.ts (4); src/core/rust-engine/store-members/ontology-repair.ts (1); src/core/rust-engine/store-members/remediation-records.ts (2); src/core/rust-engine/store-members/repair-applies.ts (10); src/shadow/write-map.ts (16); test/engine-parity/backlinks-hidden-target.test.ts (3); test/engine-parity/collate-engine-sql.test.ts (1); test/engine-parity/collate-facts-home.test.ts (3); test/engine-parity/collate-outputs.test.ts (15); test/engine-parity/coverage.ts (56); test/engine-parity/search-reads.test.ts (6); test/engine-parity/timeline.test.ts (72); test/engine-surface-coverage.test.ts (56); test/family-tail-sites-sql-pin.test.ts (2); test/helpers/postgres-engine-sql-cases.ts (61)

### 7.5: Rust engine repair plans and repairs

Depends on: 7.4. Files 92, hub units 311, A1 882, test lines 2337.

```
behavior-changes.d/derived_alias_frontmatter_row_lane6.md	0	0
changelog.d/vorflux-slug-spelling-doctor-rust.md	0	0
changelog.d/vorflux-slug-spelling-repair-rust.md	0	0
docs/architecture/key-files/access.md	0	0
rust/docs/store/slug-spelling-repair.md	0	0
src/commands/repair-jsonb.ts	6	0
src/commands/repair-propose.ts	5	0
src/core/engine-sql/repair-fence-scans.ts	77	0
src/core/facts/conversation-publication.ts	35	0
src/core/repair/accepted-takes.ts	4	0
src/core/repair/access.ts	3	0
src/core/repair/agent-session-facts.ts	14	0
src/core/repair/aliases.ts	21	0
src/core/repair/atom-fence-rows.ts	3	0
src/core/repair/atoms-restore.ts	9	0
src/core/repair/attribution-backfill.ts	7	0
src/core/repair/captured-facts.ts	12	0
src/core/repair/connector-fences.ts	3	0
src/core/repair/consolidate-ties.ts	3	0
src/core/repair/contact-rows.ts	5	0
src/core/repair/content-receipt-root.ts	6	0
src/core/repair/contextual-mode.ts	1	0
src/core/repair/conversation-labels.ts	24	0
src/core/repair/core.ts	10	0
src/core/repair/duplicate-facts.ts	14	0
src/core/repair/extractor-facts.ts	22	0
src/core/repair/fact-claim-dates.ts	9	0
src/core/repair/facts-rehome.ts	4	0
src/core/repair/failed-writes.ts	13	0
src/core/repair/fences.ts	11	0
src/core/repair/file-drift-class.ts	2	0
src/core/repair/file-drift.ts	8	0
src/core/repair/frontmatter.ts	18	0
src/core/repair/ghost-pages.ts	1	0
src/core/repair/label-write.ts	1	0
src/core/repair/loop-facts.ts	2	0
src/core/repair/lost-fence-rows.ts	13	0
src/core/repair/moved-pages.ts	4	0
src/core/repair/ontology-facts.ts	7	0
src/core/repair/open-facts.ts	18	0
src/core/repair/origin-carry.ts	28	0
src/core/repair/overwritten-edits.ts	3	0
src/core/repair/receipt-compaction.ts	7	0
src/core/repair/redacted-facts.ts	9	0
src/core/repair/rename-identity.ts	3	0
src/core/repair/rotation.ts	5	0
src/core/repair/rows-behind.ts	2	0
src/core/repair/safe-chunks.ts	2	0
src/core/repair/secret-spans.ts	57	0
src/core/repair/segmented-mirror.ts	11	0
src/core/repair/segmented-tiling.ts	1	0
src/core/repair/settle.ts	14	0
src/core/repair/slug-conflicts.ts	9	0
src/core/repair/split-facts.ts	2	0
src/core/repair/stale-atoms.ts	4	0
src/core/repair/take-supersession.ts	4	0
src/core/repair/timeline-comments.ts	7	0
src/core/repair/timeline-order.ts	6	0
src/core/repair/timeline.ts	2	0
src/core/repair/unwithdrawn-facts.ts	9	0
src/core/repair/url-clone-fences.ts	6	0
src/core/trust/marker-repair.ts	2	0
test/attribution-backfill-history.test.ts	0	20
test/doctor-child-orphans.test.ts	0	12
test/doctor-derived-sql.test.ts	0	111
test/e2e/repair-orphan-children-plan-postgres.test.ts	0	4
test/engine-parity/delete-page.test.ts	0	173
test/engine-parity/doctor-derived.test.ts	0	355
test/engine-parity/repair-busy.test.ts	0	90
test/engine-parity/repair-facts-previews.test.ts	0	174
test/engine-parity/repair-fence-kinds.test.ts	0	158
test/engine-parity/repair-frontmatter-holds.test.ts	0	54
test/engine-parity/repair-hold-reads.test.ts	0	107
test/engine-parity/repair-page-scans.test.ts	0	220
test/engine-parity/repair-plan-scans.test.ts	0	143
test/engine-parity/repair-slug-spelling.test.ts	0	20
test/engine-parity/slug-spelling-repair-reads.test.ts	0	89
test/engine-parity/sync-restored-file-holds.test.ts	0	28
test/frontmatter-validate-slug-565.test.ts	0	2
test/large-pages/byte-order-slug-indexes.test.ts	0	184
test/oauth-sweep-rotations-engine.test.ts	0	65
test/pathological/c7-content-receipt-root.test.ts	0	15
test/pathological/s-51-rename-identity-unreadable.test.ts	0	2
test/repair-busy.test.ts	0	16
test/repair-file-drift-whole-class-reapply.test.ts	0	5
test/repair-orphan-children-5216.test.ts	0	9
test/repair-slug-conflicts-sync-screen.test.ts	0	47
test/repair-slug-spelling.test.ts	0	9
test/repair-timeline-order.test.ts	0	6
test/slug-spelling-read-failure.test.ts	0	7
test/terminal-classify-6696.test.ts	0	8
test/timeline-date-parity.test.ts	0	48
```

Hub units: src/core/engine-members/read-statements.ts (6); src/core/engine.ts (24); src/core/pglite-engine.ts (30); src/core/postgres-engine.ts (30); src/core/rust-engine/member-access.ts (30); src/core/rust-engine/members/content.ts (8); src/core/rust-engine/members/ledgers.ts (6); src/core/rust-engine/members/pages.ts (16); src/core/rust-engine/owner-ipc/typed-member-classes.ts (30); src/core/rust-engine/store-members/index.ts (1); src/core/rust-engine/store-members/managed-sync-orphans.ts (2); src/core/rust-engine/store-members/repair-fence-scans.ts (5); src/core/rust-engine/store-members/repair-page-reads.ts (2); src/core/rust-engine/store-members/repair-page-scans.ts (3); src/core/rust-engine/store-members/repair-plan-scans.ts (5); src/core/rust-engine/store-members/takes-reads.ts (6); src/core/rust-engine/store-members/timeline-repair-reads.ts (5); src/core/rust-engine/store-members/versions.ts (3); src/shadow/write-map.ts (3); test/engine-parity/collate-repair-scans.test.ts (3); test/engine-parity/coverage.ts (30); test/engine-parity/takes.test.ts (1); test/engine-sql-dynamic-pins-a.test.ts (2); test/engine-surface-coverage.test.ts (30); test/helpers/postgres-engine-sql-cases.ts (30)

### 7.6: Rust engine write journal

Depends on: 6.7. Files 9, hub units 52, A1 77, test lines 183.

```
changelog.d/rust-engine-journal-writer-2.md	0	0
changelog.d/rust-engine-journal-writer.md	0	0
rust/crates/gbrain-store/tests/journal.rs	0	0
rust/docs/store/journal.md	0	0
src/core/forecast-journal.ts	6	0
src/core/takes-horizon.ts	11	0
test/engine-parity/write-request-reads.test.ts	0	148
test/held-read-signals.test.ts	0	16
test/persistence-journal.test.ts	0	4
```

Hub units: src/core/engine-members/read-statements.ts (5); src/core/pglite-engine.ts (5); src/core/postgres-engine.ts (5); src/core/rust-engine/member-access.ts (5); src/core/rust-engine/members/ledgers.ts (5); src/core/rust-engine/owner-ipc/typed-member-classes.ts (5); src/core/rust-engine/store-members/takes-reads.ts (5); src/shadow/write-map.ts (2); test/engine-parity/coverage.ts (5); test/engine-surface-coverage.test.ts (5); test/helpers/postgres-engine-sql-cases.ts (5)

### 8.1: Rust engine derived generations and rebuilds

Depends on: 6.6, 7.4. Files 73, hub units 404, A1 607, test lines 5403.

```
changelog.d/rust-engine-concept-rebuild-rust.md	0	0
changelog.d/rust-engine-derived-generations.md	0	0
changelog.d/rust-engine-version-reason-rust.md	0	0
changelog.d/rust-lane-versions-exclude-private.md	0	0
changelog.d/vorflux-l11-sync-conversion.md	0	0
docs/architecture/derived-census.tsv	0	0
rust/docs/store/page_extraction_state.md	0	0
src/commands/extract-explain.ts	9	0
src/commands/extract-mentions-explain.ts	6	0
src/commands/extract-timeline-db.ts	2	0
src/commands/extract.ts	4	0
src/core/cycle/concept-redirects.ts	1	0
src/core/cycle/connector-atoms.ts	6	0
src/core/cycle/extract-atoms-input.ts	6	0
src/core/cycle/extract-atoms-stamp.ts	8	0
src/core/cycle/extract-atoms.ts	18	0
src/core/cycle/synthesize-concepts.ts	5	0
src/core/cycle/synthesize-generations.ts	1	0
src/core/engine-sql/page-extraction-state.ts	89	0
src/core/extract-timeline-from-meetings.ts	1	0
src/core/extract/receipt-writer.ts	3	0
src/core/extraction-lag.ts	4	0
src/core/extraction-watermark.ts	9	0
src/core/generations/ledger-scrub.ts	2	0
src/core/generations/managed.ts	8	0
src/core/generations/publish.ts	33	0
src/core/guests/derived.ts	1	0
src/core/link-extraction.ts	2	0
src/core/ops/extraction.ts	2	0
src/core/ops/get-page-projection.ts	1	0
src/core/page-state/projection-upgrade-notice.ts	1	0
src/core/page-state/projection-window.ts	10	0
src/core/page-state/versions.ts	11	0
src/core/rust-engine/store-members/extraction.ts	17	0
test/agent-policy.test.ts	0	1
test/attendance-extraction-bounds.test.ts	0	3
test/concept-rebuild-purge-9653.test.ts	0	9
test/derived-origin-recheck-plan.test.ts	0	3
test/doctor-search-sql.test.ts	0	253
test/embedding-completion-atomic.serial.test.ts	0	1
test/engine-parity/attendance-pages.test.ts	0	92
test/engine-parity/chronicle-publish-parity.test.ts	0	213
test/engine-parity/concept-rebuild.test.ts	0	223
test/engine-parity/doctor-search.test.ts	0	347
test/engine-parity/entity-reads.test.ts	0	388
test/engine-parity/extract-bookkeeping.test.ts	0	79
test/engine-parity/graduation-catalog.test.ts	0	91
test/engine-parity/managed-refresh-on-rust.test.ts	0	237
test/engine-parity/page-extraction-state.test.ts	0	212
test/engine-parity/projection-reseal.test.ts	0	103
test/engine-parity/segmented-purge-writes.test.ts	0	252
test/engine-parity/writer-versions.test.ts	0	256
test/eval-synthesize-concepts-routing.test.ts	0	2
test/extract-facts-guard-rollup.test.ts	0	17
test/extract-receipt-sealed-7620.test.ts	0	5
test/extract-rollup-halt-reasons-5495.test.ts	0	19
test/import-extract-links.test.ts	0	41
test/large-pages/projection-queue-order.test.ts	0	96
test/loops-extract-run.serial.test.ts	0	7
test/page-projection-origin.test.ts	0	7
test/pathological/d10-derived-atom-file-overwrite.test.ts	0	4
test/pathological/d11-derived-retired-atom-unlink.test.ts	0	4
test/pathological/h6-managed-atom-retirement-safety-10922.test.ts	0	2
test/persistence-writer-versions.test.ts	0	2
test/rank-entities.test.ts	0	19
test/rust-derived-generations.test.ts	0	238
test/rust-engine-derived-links-on-clone.test.ts	0	170
test/rust-engine-legacy-spelling-write.test.ts	0	82
test/rust-fence-generations.test.ts	0	178
test/rust-generation-fence-evidence.test.ts	0	239
test/rust-generation-fence-restore.test.ts	0	176
test/rust-generation-repair.test.ts	0	303
test/rust-managed-refresh-hold.test.ts	0	173
```

Hub units: src/core/engine-members/facts-statements.ts (3); src/core/engine-members/persistence.ts (16); src/core/engine-members/read-statements.ts (3); src/core/engine.ts (7); src/core/pglite-engine.ts (29); src/core/postgres-engine.ts (29); src/core/rust-engine/member-access.ts (44); src/core/rust-engine/members.ts (2); src/core/rust-engine/members/content.ts (3); src/core/rust-engine/members/facts.ts (1); src/core/rust-engine/members/ledgers.ts (2); src/core/rust-engine/members/pages.ts (7); src/core/rust-engine/members/persistence.ts (18); src/core/rust-engine/owner-ipc/typed-member-classes.ts (29); src/core/rust-engine/store-members/cli-reads-import.ts (1); src/core/rust-engine/store-members/derived-generations.ts (16); src/core/rust-engine/store-members/extract-bookkeeping.ts (2); src/core/rust-engine/store-members/index.ts (1); src/core/rust-engine/store-members/ontology.ts (1); src/core/rust-engine/store-members/page-extraction-state.ts (5); src/core/rust-engine/store-members/projection-rebuild.ts (16); src/core/rust-engine/store-members/versions.ts (4); src/shadow/write-map.ts (22); test/engine-parity/collate-doctor-access.test.ts (13); test/engine-parity/collate-engine-sql.test.ts (4); test/engine-parity/coverage.ts (29); test/engine-parity/extraction.test.ts (1); test/engine-parity/harness.ts (2); test/engine-parity/takes.test.ts (1); test/engine-parity/versions-raw.test.ts (14); test/engine-sql-caller-raw-sql-pins.test.ts (3); test/engine-surface-coverage.test.ts (29); test/helpers/postgres-engine-sql-cases.ts (46); test/remote-read-floor.test.ts (1)

### 8.2: Rust engine search, embeddings, slot history and eval harness

Depends on: 7.5, 8.1. Files 142, hub units 399, A1 1576, test lines 9104.

```
changelog.d/memory-recall-dates-rust.md	0	0
changelog.d/rust-engine-embed-configured.md	0	0
changelog.d/rust-engine-eval-scan-parity.md	0	0
changelog.d/rust-engine-keyed-bench-fixed-rank.md	0	0
changelog.d/rust-engine-lean-keyword-writes.md	0	0
changelog.d/rust-engine-search-stamp-options.md	0	0
changelog.d/rust-engine-title-query-repeated-prefix.md	0	0
changelog.d/rust-engine-vector-parity-reds.md	0	0
changelog.d/rust-engine-vector-scan-speed.md	0	0
changelog.d/rust-lane-chunks-and-sql-query.md	0	0
changelog.d/rust-lane-query-search-rest.md	0	0
changelog.d/rust-lane-relational-recall.md	0	0
changelog.d/rust-lane-search-unsealed.md	0	0
changelog.d/rust-recall-slot-ends-refusal.md	0	0
changelog.d/vorflux-vector-candidate-window-rust.md	0	0
docs/architecture/key-files/core-memory.md	0	0
internal/docs/plans/rust-keyword-index.md	0	0
rust/crates/gbrain-store/src/keyword/prefold/tests.rs	3	0
rust/crates/gbrain-store/src/vectors.rs	40	0
rust/docs/store/embed-stale-work.md	0	0
src/commands/embed.ts	3	0
src/commands/embeddings.ts	10	0
src/commands/eval-whoknows.ts	11	0
src/commands/migrate-embeddings.ts	24	0
src/commands/recall.ts	1	0
src/commands/reindex-search-vector.ts	15	0
src/core/context/resolve-ipc.ts	1	0
src/core/context/retrieval-reflex.ts	3	0
src/core/embed-consent.ts	10	0
src/core/embed-stale.ts	12	0
src/core/embedding-invalidation.ts	9	0
src/core/embedding-migration-worst-case.ts	2	0
src/core/embedding-migration.ts	5	0
src/core/engine-sql/contradictions-cycle.ts	250	0
src/core/engine-sql/eval-harness-reads.ts	383	0
src/core/function-search-path.ts	1	0
src/core/held-embedding.ts	4	0
src/core/ops/context.ts	12	0
src/core/ops/qm-memory.ts	1	0
src/core/ops/search-exact.ts	4	0
src/core/ops/search-type-filter.ts	11	0
src/core/ops/search.ts	17	0
src/core/page-state/contextual-proof.ts	4	0
src/core/rust-engine/store-members/embedding-install.ts	57	0
src/core/rust-engine/store-members/eval-capture.ts	9	0
src/core/rust-engine/store-members/keyword.ts	101	0
src/core/rust-engine/store-members/search-filters.ts	78	0
src/core/rust-engine/store-members/vectors.ts	25	0
src/core/search/alias-fanout.ts	1	0
src/core/search/dedup.ts	14	0
src/core/search/embedding-column.ts	4	0
src/core/search/evidence-delivery.ts	16	0
src/core/search/explain-target.ts	5	0
src/core/search/frontmatter-where.ts	4	0
src/core/search/hybrid.ts	10	0
src/core/search/hybrid/rank.ts	5	0
src/core/search/image-vector-presence.ts	8	0
src/core/search/query-cache-gate.ts	3	0
src/core/search/query-cache.ts	35	0
src/core/search/read-enrichment.ts	6	0
src/core/search/relational-recall.ts	12	0
src/core/search/slot-ends.ts	4	0
src/core/search/slot-history.ts	6	0
src/core/source-resolver.ts	11	0
src/eval/shared/embed-cache.ts	1	0
test/advisor-ranking-eval.test.ts	0	5
test/ambient-recall.test.ts	0	14
test/cli-socket-context.test.ts	0	6
test/config-embedding-disabled-planes.test.ts	0	1
test/core-memory.test.ts	0	8
test/dispatch-vector-incomplete.serial.test.ts	0	14
test/doctor-retrieval-reflex.test.ts	0	22
test/e2e/readiness-jit-postgres.test.ts	0	11
test/embed-consent-wrapper-estimate.test.ts	0	45
test/embed-stale-sql-pin.test.ts	0	67
test/embedding-dim-check-facts.test.ts	0	8
test/embedding-disabled-advice.test.ts	0	3
test/embedding-mismatch-rust-recipe.test.ts	0	38
test/embedding-readiness.test.ts	0	9
test/embedding-recovery.serial.test.ts	0	5
test/engine-parity/embed-stale-facts.test.ts	0	162
test/engine-parity/embedding-catalog.test.ts	0	175
test/engine-parity/embedding-install.test.ts	0	105
test/engine-parity/eval-harness-reads.test.ts	0	717
test/engine-parity/fact-keys-private-title.test.ts	0	97
test/engine-parity/generation-page-rows-order.test.ts	0	70
test/engine-parity/hidden-refusals-2.test.ts	0	315
test/engine-parity/hot-memory-watermark.test.ts	0	56
test/engine-parity/keyword-visibility.test.ts	0	359
test/engine-parity/link-temporal.test.ts	0	723
test/engine-parity/memory-mutation-reads.test.ts	0	293
test/engine-parity/recall-members.test.ts	0	259
test/engine-parity/relational-reads.test.ts	0	238
test/engine-parity/repair-fence-scans.test.ts	0	159
test/engine-parity/retrieval-coverage.test.ts	0	486
test/engine-parity/retrieval-reflex.test.ts	0	181
test/engine-parity/search-cjk.test.ts	0	161
test/engine-parity/search-space-separators.test.ts	0	114
test/engine-parity/segment-regions.test.ts	0	125
test/engine-parity/segmented-embedding.test.ts	0	174
test/engine-parity/slot-ends-refusal.test.ts	0	110
test/engine-parity/vector-candidate-window.test.ts	0	60
test/engine-parity/vector-options.test.ts	0	252
test/engine-parity/vector-score-order.test.ts	0	163
test/engine-parity/whoami-embedding-fix.test.ts	0	71
test/eval-harness-scan-sql.test.ts	0	215
test/eval-harness-sql-pin.test.ts	0	159
test/eval-longmemeval-cli-smoke.test.ts	0	2
test/evidence-date-header.test.ts	0	8
test/facts-slot-history-gbra574.test.ts	0	107
test/helpers/embed-projection-mock.ts	0	21
test/init-cold-home-embedding.test.ts	0	2
test/mcp-backup-nag.serial.test.ts	0	34
test/memory-mutation-reads-sql-pin.test.ts	0	159
test/migrate-embeddings-status-identity.test.ts	0	71
test/projection-readiness.test.ts	0	19
test/query-op-limit-mode-4356.serial.test.ts	0	2
test/recall-ranked-query-gst4039.test.ts	0	5
test/reindex-search-vector.serial.test.ts	0	15
test/rerank-degraded-notice.serial.test.ts	0	14
test/retrieval-reflex.test.ts	0	2
test/rust-embedding-effect.test.ts	0	105
test/rust-embedding-install-column.test.ts	0	139
test/rust-init-embedding-config.test.ts	0	90
test/rust-init-embedding-width.serial.test.ts	0	244
test/rust-owner-read-policy.test.ts	0	63
test/rust-private-reads-policy.test.ts	0	193
test/rust-vector-search-cli.serial.test.ts	0	150
test/search-during-upgrade-rebuild-9192.test.ts	0	2
test/search-entity-resolve-concurrency.test.ts	0	1
test/search-post-rerank-concurrency.test.ts	0	2
test/search-response-meta-concurrency.test.ts	0	4
test/search/coverage-capped-count.serial.test.ts	0	85
test/search/post-fusion-concurrent-reads.test.ts	0	38
test/search/rebuild-progress-queue-first-10367.test.ts	0	10
test/search/rebuild-progress-steady-state.test.ts	0	11
test/surfaced-reads-sql-pin.test.ts	0	102
test/token-read-shared.test.ts	0	18
test/turn-context.test.ts	0	3
test/unowned-capability-refusal.test.ts	0	247
test/vector-embedding-parity.test.ts	0	38
test/write-context-sql-text.test.ts	0	25
```

Hub units: src/core/engine-members/embed-stale.ts (3); src/core/engine-members/read-statements.ts (25); src/core/engine.ts (1); src/core/pglite-engine.ts (30); src/core/postgres-engine.ts (29); src/core/rust-engine.ts (1); src/core/rust-engine/member-access.ts (32); src/core/rust-engine/members.ts (7); src/core/rust-engine/members/content.ts (17); src/core/rust-engine/members/cycle.ts (1); src/core/rust-engine/members/ledgers.ts (17); src/core/rust-engine/members/records.ts (1); src/core/rust-engine/owner-ipc/routes.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (28); src/core/rust-engine/store-members/embed-stale-work.ts (3); src/core/rust-engine/store-members/embedding-catalog.ts (7); src/core/rust-engine/store-members/eval-harness-reads.ts (11); src/core/rust-engine/store-members/index.ts (2); src/core/rust-engine/store-members/memory-mutation-reads.ts (7); src/shadow/write-map.ts (7); test/engine-parity/collate-doctor.test.ts (21); test/engine-parity/coverage.ts (29); test/engine-parity/family-tail-sites.test.ts (1); test/engine-parity/hot-memory-meta.test.ts (11); test/engine-parity/refusal-swallow-sites.test.ts (14); test/engine-parity/search-privacy.test.ts (17); test/engine-parity/search-private-fence.test.ts (3); test/engine-parity/search.test.ts (7); test/engine-sql-caller-raw-sql-pins.test.ts (7); test/engine-surface-coverage.test.ts (29); test/family-tail-sites-sql-pin.test.ts (1); test/helpers/postgres-engine-sql-cases.ts (29)

### 8.3: Rust engine managed sync, sources and topology

Depends on: 7.5, 8.1. Files 148, hub units 470, A1 833, test lines 8712.

```
.gitleaksignore	0	0
changelog.d/adoption-keeps-skill-files.md	0	0
changelog.d/exclusive-source-lock-typed-member.md	0	0
changelog.d/managed-swap-losses.md	0	0
changelog.d/page-twin-parity-tie.md	0	0
changelog.d/rust-engine-source-order-callers.md	0	0
changelog.d/vorflux-l11-sync-edges.md	0	0
changelog.d/vorflux-l11-sync-stops.md	0	0
changelog.d/vorflux-row61-managed-prepare-rust.md	0	0
docs/architecture/key-files/agent-bootstrap-continued-more.md	0	0
docs/architecture/key-files/agent-bootstrap-continued.md	0	0
docs/architecture/key-files/ambient-capture.md	0	0
docs/architecture/key-files/canonical-reconciliation-continued.md	0	0
docs/architecture/key-files/canonical-reconciliation.md	0	0
docs/architecture/key-files/commands-1.md	0	0
docs/architecture/key-files/commands-2-more.md	0	0
docs/architecture/key-files/commands-2.md	0	0
docs/architecture/key-files/commands-3-continued.md	0	0
docs/architecture/key-files/commands-3.md	0	0
docs/architecture/key-files/commands-4-continued.md	0	0
docs/architecture/key-files/commands-4.md	0	0
docs/architecture/key-files/commands-5.md	0	0
docs/architecture/key-files/core-ai.md	0	0
docs/architecture/key-files/core-search-1-continued.md	0	0
docs/architecture/key-files/core-search-1.md	0	0
docs/architecture/key-files/core-search-2.md	0	0
docs/architecture/key-files/core-services-1.md	0	0
docs/architecture/key-files/core-services-2-continued.md	0	0
docs/architecture/key-files/core-services-2-more.md	0	0
docs/architecture/key-files/core-services-2.md	0	0
docs/architecture/key-files/core-utilities-1-continued.md	0	0
docs/architecture/key-files/core-utilities-1.md	0	0
docs/architecture/key-files/core-utilities-2-continued.md	0	0
docs/architecture/key-files/engines-1-continued.md	0	0
docs/architecture/key-files/engines-1.md	0	0
docs/architecture/key-files/engines-2-continued-2.md	0	0
docs/architecture/key-files/engines-2-continued.md	0	0
docs/architecture/key-files/engines-2-last.md	0	0
docs/architecture/key-files/engines-2-more-continued.md	0	0
docs/architecture/key-files/engines-2-more.md	0	0
docs/architecture/key-files/engines-2.md	0	0
docs/architecture/key-files/entity-recall.md	0	0
docs/architecture/key-files/entrypoints-and-docs.md	0	0
docs/architecture/key-files/files-and-sync-1-continued.md	0	0
docs/architecture/key-files/files-and-sync-1.md	0	0
docs/architecture/key-files/files-and-sync-2.md	0	0
docs/architecture/key-files/managed-sync-bookkeeping.md	0	0
docs/architecture/key-files/mcp.md	0	0
docs/architecture/key-files/page-history.md	0	0
docs/architecture/key-files/runtime.md	0	0
docs/architecture/key-files/schema-mutation.md	0	0
docs/architecture/key-files/security-continued.md	0	0
docs/architecture/key-files/security.md	0	0
docs/architecture/key-files/tooling-and-tests.md	0	0
docs/guides/live-sync.md	0	0
scripts/check-source-config-leak.sh	3	0
src/commands/doctor/checks/origin-twins.ts	1	0
src/commands/files.ts	19	0
src/commands/google.ts	6	0
src/commands/import-links.ts	3	0
src/commands/import.ts	9	0
src/core/access/open-twins.ts	4	0
src/core/apple-contacts/apple-contacts-source.ts	1	0
src/core/bootstrap/verify.ts	57	0
src/core/code-intel/recursive-walk.ts	14	0
src/core/code-intel/traversal-cache.ts	11	0
src/core/connectors/api-source.ts	4	0
src/core/connectors/db-cursor.ts	11	0
src/core/context/corpus-source.ts	1	0
src/core/engine-sql/connector-db-cursor.ts	30	0
src/core/engine-sql/files.ts	2	0
src/core/git/redact-finish.ts	17	0
src/core/github-source.ts	5	0
src/core/google/counterparty.ts	2	0
src/core/google/file-modes.ts	3	0
src/core/google/google-source.ts	1	0
src/core/imessage/imessage-source.ts	1	0
src/core/import-chunk-reuse.ts	1	0
src/core/import-file.ts	10	0
src/core/meetings/meetings-source.ts	6	0
src/core/multi-source-drift.ts	4	0
src/core/onboard/checks.ts	63	0
src/core/onboard/impact-capture.ts	25	0
src/core/onboard/onboard-propose.ts	1	0
src/core/ops/files.ts	40	0
src/core/ops/put-page-revision-source.ts	5	0
src/core/sync-concurrency.ts	9	0
test/apple-contacts-source.test.ts	0	2
test/automatic-sync-pull-policy.test.ts	0	11
test/doctor-schema-error-predicates.test.ts	0	21
test/doctor-typed-reads-deadline-pg.test.ts	0	75
test/doctor-unknown-reads-7145.test.ts	0	25
test/engine-parity/calibration-profiles.test.ts	0	226
test/engine-parity/cli-reads-import.test.ts	0	520
test/engine-parity/connector-attempts.test.ts	0	94
test/engine-parity/connector-retry-rerun.test.ts	0	170
test/engine-parity/connector-statements-on-rust.test.ts	0	496
test/engine-parity/doctor-sources.test.ts	0	111
test/engine-parity/enclosed-plain-root.test.ts	0	363
test/engine-parity/extract-all-segmented.test.ts	0	103
test/engine-parity/fence-row-trust.test.ts	0	160
test/engine-parity/fenced-import-purge.test.ts	0	92
test/engine-parity/files-ops-sites.test.ts	0	368
test/engine-parity/github-connector-sync-end-to-end.test.ts	0	138
test/engine-parity/held-fact-folder-rule.test.ts	0	65
test/engine-parity/import-folder-stamp.test.ts	0	141
test/engine-parity/import-members.test.ts	0	314
test/engine-parity/meeting-pages.test.ts	0	57
test/engine-parity/meetings-sync.test.ts	0	66
test/engine-parity/mention-pass.test.ts	0	217
test/engine-parity/persistence.test.ts	0	1988
test/engine-parity/repair-aliases.test.ts	0	87
test/engine-parity/repair-page-reads.test.ts	0	119
test/engine-parity/source-order-callers.test.ts	0	120
test/engine-parity/source-verify-reads.test.ts	0	65
test/engine-parity/sources-add-json.test.ts	0	57
test/engine-parity/sync-route.test.ts	0	159
test/engine-parity/tie-purge-files-links-facts.test.ts	0	141
test/engine-parity/world-only-spelling-read.test.ts	0	169
test/extract-rollup-schema-diagnostics.test.ts	0	12
test/files-ops-sites-sql-pin.test.ts	0	243
test/files.test.ts	0	4
test/git-writer-safety-7381.serial.test.ts	0	2
test/head-blocker-store-member.test.ts	0	31
test/imessage-source.test.ts	0	4
test/import-abort-error.test.ts	0	18
test/import-default-write-guard-once.test.ts	0	22
test/import-source-id-last-sync-at.test.ts	0	12
test/managed-commands-over-owner-socket.serial.test.ts	0	258
test/managed-connector-routing.serial.test.ts	0	4
test/managed-stores.test.ts	0	70
test/managed-sync-orphans-incarnation-6518.test.ts	0	4
test/mcp-default-write-advisory.test.ts	0	5
test/meetings-source.test.ts	0	4
test/pathological/a50-unmanaged-expired-sources.test.ts	0	4
test/postgres-write-read-only-retry.test.ts	0	197
test/rust-guest-source-row.test.ts	0	10
test/rust-managed-hold.test.ts	0	258
test/rust-writer-failures-source-check.serial.test.ts	0	193
test/source-boundary-mutation-errors.test.ts	0	12
test/source-id-order-collation.test.ts	0	112
test/source-resolver-default-write-guard.test.ts	0	7
test/sources-add-default-search.test.ts	0	2
test/sources-push-cli.serial.test.ts	0	4
test/sync-all-parallel.test.ts	0	6
test/sync-handler-sync-enabled.test.ts	0	2
test/sync-inexact-rename-6729.test.ts	0	4
test/sync-waiver-unreadable-6712.test.ts	0	0
```

Hub units: src/core/engine-members/ledgers.ts (9); src/core/engine-members/persistence.ts (2); src/core/engine-members/read-statements.ts (1); src/core/engine.ts (27); src/core/pglite-engine.ts (39); src/core/postgres-engine.ts (39); src/core/rust-engine/member-access.ts (50); src/core/rust-engine/members/facts.ts (1); src/core/rust-engine/members/ledgers.ts (1); src/core/rust-engine/members/pages.ts (20); src/core/rust-engine/members/records.ts (17); src/core/rust-engine/owner-ipc/typed-member-classes.ts (39); src/core/rust-engine/store-members/calibration-profiles.ts (3); src/core/rust-engine/store-members/cli-reads-import.ts (3); src/core/rust-engine/store-members/cli-sources.ts (11); src/core/rust-engine/store-members/files-ops.ts (19); src/core/rust-engine/store-members/files-sources.ts (3); src/core/rust-engine/store-members/git-gap-census.ts (9); src/core/rust-engine/store-members/head-blocker.ts (5); src/core/rust-engine/store-members/import-members.ts (4); src/core/rust-engine/store-members/index.ts (3); src/core/rust-engine/store-members/managed-sync-orphans.ts (1); src/core/rust-engine/store-members/sync-hold-store.ts (1); src/core/rust-engine/store-members/takes-reads.ts (1); src/shadow/write-map.ts (12); test/engine-parity/coverage.ts (39); test/engine-parity/takes.test.ts (1); test/engine-parity/traversal-cache.test.ts (10); test/engine-sql-caller-raw-sql-pins.test.ts (15); test/engine-surface-coverage.test.ts (39); test/helpers/postgres-engine-sql-cases.ts (46)

### 8.4: Rust engine managed sync, sources and topology

Depends on: 8.2, 8.3. Files 74, hub units 97, A1 300, test lines 7560.

```
changelog.d/rust-engine-source-delete.md	0	0
changelog.d/rust-lane-git-sync-anchor.md	0	0
changelog.d/vorflux-two-pass-symbol-order.md	0	0
src/commands/sources-add-next.ts	10	0
src/commands/sources-git-gap.ts	18	0
src/commands/sync/full.ts	5	0
src/commands/sync/holds.ts	14	0
src/commands/sync/imports.ts	2	0
src/commands/sync/perform.ts	1	0
src/commands/sync/plain-directory.ts	2	0
src/commands/sync/preflight.ts	1	0
src/commands/sync/rename-reconcile.ts	3	0
src/core/persistence/head-blocker.ts	21	0
src/core/repair/legacy-twins.ts	13	0
src/core/repair/origin-twins.ts	15	0
src/core/rust-engine/store-members/raw-files.ts	17	0
src/core/search/two-pass.ts	16	0
src/core/slack/slack-source.ts	1	0
src/core/source-default-search.ts	4	0
src/core/source-health.ts	9	0
src/core/sources-not-readable.ts	10	0
src/core/sources-ops.ts	37	0
src/core/sync-applicability.ts	1	0
src/core/sync-attempt.ts	3	0
src/core/sync-cost-gate.ts	13	0
src/core/sync-git.ts	15	0
src/core/sync-pending.ts	11	0
src/core/sync-policy.ts	9	0
src/core/sync-status-report.ts	7	0
src/core/sync-upstream-rewrite.ts	3	0
src/core/sync.ts	1	0
src/core/transcripts/archive.ts	21	0
src/core/url-source-origin.ts	4	0
src/core/verbs/entity-source.ts	1	0
test/destructive-guard.test.ts	0	34
test/doctor-checkpoints-sql.test.ts	0	57
test/doctor-missing-brain-rust.test.ts	0	137
test/engine-parity/access-members.test.ts	0	782
test/engine-parity/access-migrate.test.ts	0	109
test/engine-parity/connector-kind-refusals.test.ts	0	148
test/engine-parity/jobs-health.test.ts	0	379
test/engine-parity/jobs-queue.test.ts	0	1183
test/engine-parity/migrate-embeddings-usage.test.ts	0	51
test/engine-parity/notifier-resident.test.ts	0	169
test/engine-parity/refusal-blocker-sites.test.ts	0	240
test/engine-parity/repair-facts-previews-3.test.ts	0	315
test/engine-parity/repair-owner-kinds.test.ts	0	182
test/engine-parity/repair-source-reads.test.ts	0	100
test/engine-parity/repair-twin-merge.test.ts	0	364
test/engine-parity/segment-sweep-managed.test.ts	0	120
test/engine-parity/source-archive.test.ts	0	227
test/engine-parity/source-delete.test.ts	0	221
test/engine-parity/source-last-commit.test.ts	0	106
test/engine-parity/sweep-reads.test.ts	0	202
test/engine-parity/sync-admission.test.ts	0	57
test/engine-parity/sync-run.test.ts	0	105
test/engine-parity/sync-swap-reads.test.ts	0	141
test/engine-parity/twin-merge-rows.test.ts	0	157
test/engine-parity/two-pass-symbol-order.test.ts	0	226
test/engine-parity/typed-config-reads.test.ts	0	107
test/engine-parity/wanted-markers.test.ts	0	207
test/engine-parity/writer-release.test.ts	0	199
test/import-workers-engine-kind.test.ts	0	27
test/mcp-sources-not-readable.test.ts	0	3
test/postgres-source-lock-contention.test.ts	0	140
test/read-shared-sources-sql-pin.test.ts	0	36
test/slack-source.test.ts	0	4
test/source-resolver-sole-non-default.test.ts	0	30
test/sources.test.ts	0	102
test/sync-anchor-typed-writes.test.ts	0	61
test/sync-dispatch-read-gbra133.test.ts	0	15
test/sync-rename-reconcile.serial.test.ts	0	42
test/sync-swap-refusals.test.ts	0	92
test/url-source-origin.test.ts	0	14
```

Hub units: src/core/engine-members/governance.ts (1); src/core/pglite-engine.ts (1); src/core/postgres-engine.ts (1); src/core/rust-engine/member-access.ts (2); src/core/rust-engine/members.ts (1); src/core/rust-engine/members/facts.ts (1); src/core/rust-engine/members/records.ts (1); src/core/rust-engine/owner-ipc/typed-member-classes.ts (1); src/core/rust-engine/store-members/sources.ts (1); src/core/rust-engine/store-members/trust-withdrawals.ts (1); test/engine-parity/alias-fanout-reads.test.ts (7); test/engine-parity/collate-aggregated-lists.test.ts (1); test/engine-parity/collate-persistence-a.test.ts (72); test/engine-parity/coverage.ts (1); test/engine-parity/reads-privacy.test.ts (3); test/engine-surface-coverage.test.ts (1); test/helpers/postgres-engine-sql-cases.ts (1)

### 8.5: Rust engine trust tiers, beliefs, contradictions, decide store and withdrawals

Depends on: 8.4. Files 181, hub units 867, A1 1568, test lines 18746.

```
behavior-changes.d/remote_coverage_private_pages.md	0	0
behavior-changes.d/search_coverage_exact_capped_count.md	0	0
changelog.d/fact-fingerprint-v3.md	0	0
changelog.d/labelled-only-create-rust.md	0	0
changelog.d/labelled-only-member-put-rust.md	0	0
changelog.d/labelled-only-policy-rust.md	0	0
changelog.d/labelled-only-reads-rust.md	0	0
changelog.d/remote-mention-coverage-private.md	0	0
changelog.d/rust-delete-page-labels.md	0	0
changelog.d/rust-engine-decide-writer-tiebreaks.md	0	0
changelog.d/rust-engine-decide-zero-window.md	0	0
changelog.d/rust-engine-delta-labels.md	0	0
changelog.d/rust-engine-eval-trust-gaps.md	0	0
changelog.d/rust-engine-eval-trust-members.md	0	0
changelog.d/rust-engine-fact-fingerprint-ambiguous-rust.md	0	0
changelog.d/rust-engine-fingerprint-proptest.md	0	0
changelog.d/rust-engine-generation-parity.md	0	0
changelog.d/rust-engine-generation-publish.md	0	0
changelog.d/rust-engine-generation-rest.md	0	0
changelog.d/rust-engine-generation-writes.md	0	0
changelog.d/rust-engine-red33-coverage-us.md	0	0
changelog.d/rust-engine-red34-coverage-margin.md	0	0
changelog.d/rust-engine-trust-scan-cursor.md	0	0
changelog.d/rust-lane-trust-review.md	0	0
changelog.d/rust-lane-trust-tier.md	0	0
changelog.d/rust-lane-trust.md	0	0
changelog.d/rust-remote-fact-floors-labelled-only.md	0	0
changelog.d/vorflux-lane9-countuntrusted.md	0	0
changelog.d/vorflux-snapshot-body-generation.md	0	0
docs/architecture/key-files/belief-ledger.md	0	0
docs/architecture/key-files/core-decide.md	0	0
rust/crates/gbrain-napi/src/families/trust_tier_reads.rs	4	0
rust/crates/gbrain-store/src/eval_capture/decide_store/receipts.rs	27	0
rust/crates/gbrain-store/src/trust/tier_reads.rs	19	0
rust/crates/gbrain-store/src/trust/valid_time.rs	1	0
rust/crates/gbrain-store/tests/decide_store.rs	0	0
rust/crates/gbrain-store/tests/trust_tier_reads.rs	0	0
rust/docs/store/decide-store.md	0	0
rust/docs/store/pages.md	0	0
rust/docs/store/trust.md	0	0
src/commands/decide/proposals.ts	1	0
src/commands/edge-proposals.ts	14	0
src/commands/eval-suspected-contradictions.ts	2	0
src/commands/wakeshift.ts	6	0
src/core/ai/decide/review-lane.ts	2	0
src/core/belief/append.ts	24	0
src/core/belief/coverage-report.ts	7	0
src/core/belief/coverage.ts	12	0
src/core/belief/history.ts	6	0
src/core/belief/lifetimes.ts	9	0
src/core/belief/page-at-time.ts	1	0
src/core/cycle/edge-contradictions.ts	21	0
src/core/eligibility/explain.ts	11	0
src/core/eligibility/scan.ts	23	0
src/core/engine-sql/decide-store.ts	27	0
src/core/engine-sql/question-reads.ts	171	0
src/core/engine-sql/withdrawal-fence.ts	6	0
src/core/engine-sql/withdrawal-pages.ts	3	0
src/core/eval-contradictions/cost-prompt.ts	1	0
src/core/facts/forget.ts	12	0
src/core/facts/proposal-supersede.ts	7	0
src/core/facts/withdrawal-discovery.ts	7	0
src/core/facts/withdrawal.ts	25	0
src/core/ops/wakeshift.ts	21	0
src/core/persistence/forget-prepare.ts	8	0
src/core/questions/freshness.ts	13	0
src/core/questions/pages.ts	2	0
src/core/questions/receipt.ts	2	0
src/core/questions/refresh.ts	30	0
src/core/questions/service.ts	6	0
src/core/questions/store.ts	39	0
src/core/rust-engine/store-members/trust-scan.ts	26	0
src/core/search/feedback-boost.ts	10	0
src/core/trust/backfill.ts	36	0
src/core/trust/confirm.ts	15	0
src/core/trust/min-trust.ts	5	0
src/core/trust/owner-actions.ts	3	0
src/core/trust/page-handlers.ts	3	0
src/core/trust/proposals.ts	8	0
src/core/trust/refs.ts	2	0
src/core/trust/review.ts	22	0
src/core/trust/supersede-handlers.ts	8	0
src/core/trust/timeline-projection.ts	3	0
src/core/wakeshift/spool.ts	2	0
src/core/wakeshift/terms.ts	2	0
src/core/write-gate-store.ts	34	0
test/access-labelled-only-fail-closed.test.ts	0	87
test/access-labelled-only-refusal.test.ts	0	50
test/belief-ledger-restore.serial.test.ts	0	613
test/belief-mention-disable-9548.test.ts	0	3
test/claim-head-deferred-decisions.test.ts	0	162
test/cli-page-writes.serial.test.ts	0	260
test/decide-read-request-abort.test.ts	0	9
test/edge-proposals-json-bigint.test.ts	0	5
test/edge-proposals-list-flags.test.ts	0	5
test/engine-parity/alias-trust.test.ts	0	273
test/engine-parity/belief-ledger.test.ts	0	491
test/engine-parity/belief-purge-ledger.test.ts	0	297
test/engine-parity/count-pages-untrusted.test.ts	0	268
test/engine-parity/cycle-reads.test.ts	0	93
test/engine-parity/decide-store.test.ts	0	125
test/engine-parity/edge-proposals-cli.test.ts	0	222
test/engine-parity/fact-fingerprint-ambiguous.test.ts	0	155
test/engine-parity/fact-fingerprint-corpus.test.ts	0	133
test/engine-parity/fact-update-guard.test.ts	0	125
test/engine-parity/facts-repair-sites.test.ts	0	573
test/engine-parity/facts-rest-sites.test.ts	0	1153
test/engine-parity/facts-superseded-claims.test.ts	0	69
test/engine-parity/facts-trust-owner.test.ts	0	282
test/engine-parity/facts-trust.test.ts	0	455
test/engine-parity/fence-overlay.test.ts	0	128
test/engine-parity/forget-commit.test.ts	0	209
test/engine-parity/forget-members.test.ts	0	161
test/engine-parity/forget-reach-reads.test.ts	0	357
test/engine-parity/forget-rebuild.test.ts	0	108
test/engine-parity/forget-whole-cli.test.ts	0	97
test/engine-parity/generation-write-parity.test.ts	0	196
test/engine-parity/labelled-access-allowed.test.ts	0	176
test/engine-parity/labelled-only-floor-stops.test.ts	0	146
test/engine-parity/labelled-only-floors.test.ts	0	404
test/engine-parity/labelled-only-for.test.ts	0	38
test/engine-parity/labelled-only-reads.test.ts	0	510
test/engine-parity/memory-proposal-reads.test.ts	0	77
test/engine-parity/mention-coverage.test.ts	0	258
test/engine-parity/orphan-lifetimes.test.ts	0	73
test/engine-parity/page-purge-holds.test.ts	0	147
test/engine-parity/page-withdrawal-overlay.test.ts	0	212
test/engine-parity/privacy-hold-reply.test.ts	0	80
test/engine-parity/question-reads.test.ts	0	193
test/engine-parity/remember-meta.test.ts	0	145
test/engine-parity/remember-supersede.test.ts	0	152
test/engine-parity/repair-facts-previews-4.test.ts	0	279
test/engine-parity/repair-generation-kinds.test.ts	0	247
test/engine-parity/retention-purge.test.ts	0	305
test/engine-parity/search-feedback-and-date-headers.test.ts	0	85
test/engine-parity/segmented-fence-staging.test.ts	0	73
test/engine-parity/sync20-trust-a.test.ts	0	89
test/engine-parity/telemetry.test.ts	0	506
test/engine-parity/tie-break-stale-orphan-edge-downgrade.test.ts	0	151
test/engine-parity/timeline-held-rows.test.ts	0	113
test/engine-parity/trust-backfill.test.ts	0	71
test/engine-parity/trust-keep-ports-sync20.test.ts	0	94
test/engine-parity/trust-proposals.test.ts	0	192
test/engine-parity/trust-reads.test.ts	0	653
test/engine-parity/trust-withdrawals.test.ts	0	215
test/engine-parity/trust-write-gate.test.ts	0	248
test/engine-parity/withdrawal-fence.test.ts	0	117
test/engine-parity/withdrawal-forget.test.ts	0	181
test/engine-sql-page-trust-rows-golden.test.ts	0	98
test/env-trust.test.ts	0	19
test/extract-mentions-engines.serial.test.ts	0	227
test/fact-embedding-withdrawal-antijoin-6960.test.ts	0	1
test/fact-fingerprint-corpus.test.ts	0	14
test/fact-fingerprint-v3-encoding.test.ts	0	51
test/fact-fingerprint-v3.test.ts	0	187
test/facts-rest-sites-sql-pin.test.ts	0	764
test/feedback-boost.test.ts	0	18
test/fence-repair-receipts.test.ts	0	24
test/forget-expiry-zone.test.ts	0	122
test/labelled-only-fail-closed.test.ts	0	21
test/labelled-only-owner-snapshot.test.ts	0	48
test/mention-coverage-members.test.ts	0	103
test/onboard-coverage-invariants.test.ts	0	17
test/pathological/a12-withdrawal-mirror-gate.test.ts	0	17
test/pathological/a68-memory-proposal-upkeep.test.ts	0	5
test/purge-plan-sql-pin.test.ts	0	164
test/question-reads-sql-pin.test.ts	0	123
test/questions-rust-stops.test.ts	0	151
test/recall-question.test.ts	0	3
test/rust-generation-managed.test.ts	0	246
test/rust-generation-publish.test.ts	0	256
test/rust-generation-scrub.test.ts	0	209
test/rust-mcp-receipts.serial.test.ts	0	174
test/rust-remember-embedding-config.serial.test.ts	0	257
test/rust-withdrawal-effects.test.ts	0	92
test/slug-move-keeps-trust-9735.test.ts	0	4
test/trust-cache-invalidation.test.ts	0	2
test/trust-claim.test.ts	0	3
test/withdrawal-commit-sql-pin.test.ts	0	89
test/withdrawal-discovery-reads-sql-pin.test.ts	0	54
test/withdrawal-fence-sql-pin.test.ts	0	3
```

Hub units: src/core/engine-members/facts-statements.ts (4); src/core/engine-members/governance.ts (8); src/core/engine-members/ledgers.ts (16); src/core/engine-members/question-reads.ts (12); src/core/engine-members/read-statements.ts (4); src/core/engine.ts (26); src/core/pglite-engine.ts (64); src/core/postgres-engine.ts (64); src/core/rust-engine/member-access.ts (93); src/core/rust-engine/members.ts (2); src/core/rust-engine/members/cycle.ts (20); src/core/rust-engine/members/facts.ts (15); src/core/rust-engine/members/jobs.ts (4); src/core/rust-engine/members/ledgers.ts (16); src/core/rust-engine/members/pages.ts (11); src/core/rust-engine/owner-ipc/typed-member-classes.ts (64); src/core/rust-engine/store-members/belief-ledger.ts (18); src/core/rust-engine/store-members/contradictions.ts (2); src/core/rust-engine/store-members/edge-proposals.ts (20); src/core/rust-engine/store-members/facts-remember.ts (7); src/core/rust-engine/store-members/facts-trust-owner.ts (1); src/core/rust-engine/store-members/index.ts (5); src/core/rust-engine/store-members/pinned-questions.ts (3); src/core/rust-engine/store-members/question-reads.ts (2); src/core/rust-engine/store-members/retrieval-feedback.ts (1); src/core/rust-engine/store-members/take-proposals.ts (1); src/core/rust-engine/store-members/takes-reads.ts (1); src/core/rust-engine/store-members/trust-proposals.ts (6); src/core/rust-engine/store-members/trust-tier-reads.ts (23); src/core/rust-engine/store-members/trust-withdrawals.ts (3); src/core/rust-engine/store-members/trust-write-gate.ts (16); src/core/rust-engine/store-members/withdrawal-commit.ts (7); src/core/rust-engine/store-members/withdrawal-pages.ts (3); src/shadow/write-map.ts (26); test/engine-parity/collate-belief-cycle-walks.test.ts (13); test/engine-parity/coverage.ts (64); test/engine-parity/family-tail-sites.test.ts (12); test/engine-parity/trust-tier-reads.test.ts (45); test/engine-sql-caller-raw-sql-pins.test.ts (9); test/engine-surface-coverage.test.ts (64); test/family-tail-sites-sql-pin.test.ts (25); test/helpers/postgres-engine-sql-cases.ts (65); test/remote-read-floor.test.ts (2)

### 8.6: Rust engine takes reads and take proposals

Depends on: 8.5. Files 46, hub units 377, A1 533, test lines 7291.

```
changelog.d/rust-list-take-nudges.md	0	0
src/commands/takes.ts	7	0
src/core/cycle/grade-takes.ts	8	0
src/core/cycle/propose-takes-failures.ts	8	0
src/core/cycle/propose-takes.ts	17	0
src/core/engine-sql/takes.ts	26	0
src/core/generations/adapters/take-rows.ts	5	0
src/core/ops/takes.ts	7	0
src/core/take-proposals.ts	19	0
test/calibration-owner-holder.test.ts	0	3
test/cycle-phase-deadline.test.ts	0	14
test/engine-parity/doctor-reads.test.ts	0	173
test/engine-parity/extract-takes.test.ts	0	133
test/engine-parity/fact-purge-probes.test.ts	0	262
test/engine-parity/fact-purge-receipt-e2e.test.ts	0	205
test/engine-parity/fact-purge-sites.test.ts	0	761
test/engine-parity/generation-output-parity.test.ts	0	581
test/engine-parity/page-delete-slug-stores.test.ts	0	83
test/engine-parity/page-purge-probes.test.ts	0	364
test/engine-parity/page-purge-stores.test.ts	0	185
test/engine-parity/purge-slug-stores.test.ts	0	242
test/engine-parity/take-proposals.test.ts	0	479
test/engine-parity/take-trust-fields.test.ts	0	221
test/engine-parity/take-trust-reads.test.ts	0	118
test/engine-parity/take-vector-search.test.ts	0	180
test/engine-parity/think-gather-takes.test.ts	0	84
test/engine-sql-takes-reads.test.ts	0	51
test/extract-takes-sql-pin.test.ts	0	121
test/fact-purge-path-members.test.ts	0	328
test/grade-takes-ensemble.test.ts	0	6
test/grade-takes.test.ts	0	6
test/helpers/take-proposal-members.ts	0	27
test/page-purge-path-members.test.ts	0	271
test/page-purge-rust-refusal.test.ts	0	117
test/propose-takes-config-max-tokens.test.ts	0	3
test/propose-takes-empty-outcome-6782.test.ts	0	3
test/propose-takes-served-model.test.ts	0	3
test/propose-takes-truncation.test.ts	0	3
test/propose-takes.test.ts	0	5
test/rust-engine-admission-and-derived-links.test.ts	0	84
test/rust-engine-member-families-unique.test.ts	0	42
test/rust-engine-store.test.ts	0	906
test/rust-managed-recovery-hold.test.ts	0	173
test/rust-receipt-compaction-refusal.test.ts	0	108
test/single-consumer-second-process.serial.test.ts	0	127
test/take-proposals.test.ts	0	18
```

Hub units: src/core/engine-members/read-statements.ts (27); src/core/pglite-engine.ts (27); src/core/postgres-engine.ts (27); src/core/rust-engine/member-access.ts (31); src/core/rust-engine/members.ts (2); src/core/rust-engine/members/ledgers.ts (27); src/core/rust-engine/members/records.ts (2); src/core/rust-engine/owner-ipc/typed-member-classes.ts (27); src/core/rust-engine/owner-ipc/whole-op.ts (1); src/core/rust-engine/store-members/take-proposals.ts (17); src/core/rust-engine/store-members/takes-reads.ts (16); src/core/rust-engine/store-members/takes.ts (11); src/shadow/write-map.ts (13); test/engine-parity/collate-belief-cycle-walks.test.ts (1); test/engine-parity/coverage.ts (27); test/engine-parity/private-page-reads.test.ts (58); test/engine-parity/takes.test.ts (4); test/engine-sql-caller-raw-sql-pins.test.ts (2); test/engine-surface-coverage.test.ts (27); test/helpers/postgres-engine-sql-cases.ts (30)

### 8.7: Rust engine shared skills and group publish

Depends on: 7.6, 8.6. Files 100, hub units 138, A1 185, test lines 16264.

```
changelog.d/doctor-adopted-packs-rust.md	0	0
changelog.d/rust-engine-apply-migrations-rust-owner.md	0	0
changelog.d/rust-engine-publication-effects.md	0	0
changelog.d/rust-engine-v053-rust-skill-adoption.md	0	0
changelog.d/rust-publication-retry-limit.md	0	0
changelog.d/skill-pack-roots-rust.md	0	0
docs/architecture/key-files/shared-skills.md	0	0
docs/architecture/key-files/skills-continued.md	0	0
docs/guides/shared-brain-skills.md	0	0
src/commands/doctor/checks/shared-skills.ts	2	0
src/core/ops/skills-catalog.ts	7	0
src/core/shared-skills/catalog.ts	6	0
src/core/shared-skills/content-freshness.ts	2	0
src/core/shared-skills/membership-authority.ts	14	0
src/core/shared-skills/membership.ts	26	0
src/core/shared-skills/migration-members.ts	1	0
src/core/shared-skills/receipt-root.ts	0	0
src/core/shared-skills/restore.ts	1	0
src/core/shared-skills/retention.ts	3	0
src/core/shared-skills/source-opt-out.ts	4	0
test/apply-migrations-orchestration-lock.test.ts	0	25
test/apply-migrations-rust-client-conflict.serial.test.ts	0	178
test/apply-migrations-rust-owner.serial.test.ts	0	199
test/apply-migrations-rust-skill-adoption.serial.test.ts	0	183
test/apply-migrations-rust-swap.serial.test.ts	0	125
test/e2e/put-pages-group-postgres.test.ts	0	6
test/engine-parity/access-grants.test.ts	0	247
test/engine-parity/backup-readiness-callers.test.ts	0	142
test/engine-parity/belief-purge-probes.test.ts	0	214
test/engine-parity/captured-record-fact-reads.test.ts	0	510
test/engine-parity/checkpoint-validation.test.ts	0	275
test/engine-parity/chronicle-backfill-done.test.ts	0	99
test/engine-parity/chronicle-decision.test.ts	0	325
test/engine-parity/chronicle-executor.test.ts	0	111
test/engine-parity/doctor-raw-sites.test.ts	0	197
test/engine-parity/doctor-terminal.test.ts	0	204
test/engine-parity/entity-variants.test.ts	0	122
test/engine-parity/fact-purge-inventory-probes.test.ts	0	263
test/engine-parity/facts-quoted.test.ts	0	291
test/engine-parity/file-claims.test.ts	0	182
test/engine-parity/folder-rule-fact-reads.test.ts	0	175
test/engine-parity/forget-remember.test.ts	0	126
test/engine-parity/forget-whole.test.ts	0	166
test/engine-parity/handover-reads.test.ts	0	91
test/engine-parity/harness-consumer-stop.test.ts	0	80
test/engine-parity/journal-typed-sites.test.ts	0	299
test/engine-parity/lineage-fact-reads.test.ts	0	424
test/engine-parity/managed-import-sources-extract.test.ts	0	307
test/engine-parity/managed-on-rust.test.ts	0	418
test/engine-parity/managed-sync-on-rust.test.ts	0	154
test/engine-parity/managed-sync-run-on-rust.test.ts	0	448
test/engine-parity/mcp-get-tags.test.ts	0	61
test/engine-parity/memory-recall-dates.test.ts	0	340
test/engine-parity/mention-coverage-private.test.ts	0	200
test/engine-parity/owner-captured-record.test.ts	0	106
test/engine-parity/owner-write-privacy.test.ts	0	173
test/engine-parity/page-write-readers.test.ts	0	240
test/engine-parity/persistence-declaration.test.ts	0	345
test/engine-parity/plain-member-reads.test.ts	0	103
test/engine-parity/projection-drain-reads.test.ts	0	156
test/engine-parity/projection-rebuild-steps.test.ts	0	347
test/engine-parity/publication-retry-limit.test.ts	0	132
test/engine-parity/publication-source-lock.test.ts	0	136
test/engine-parity/put-page-reason.test.ts	0	93
test/engine-parity/query-filters.test.ts	0	155
test/engine-parity/read-shared-sources.test.ts	0	117
test/engine-parity/receipt-compaction-step.test.ts	0	99
test/engine-parity/remember-whole.test.ts	0	82
test/engine-parity/repair-bookkeeping.test.ts	0	318
test/engine-parity/repair-secret-spans.test.ts	0	732
test/engine-parity/resident-projection.test.ts	0	71
test/engine-parity/segment-pending-stamp.test.ts	0	89
test/engine-parity/shared-skill-adoption.test.ts	0	205
test/engine-parity/shared-skill-members.test.ts	0	576
test/engine-parity/skill-pack-roots.test.ts	0	173
test/engine-parity/slot-ends-callers.test.ts	0	97
test/engine-parity/slot-ends-unslotted-gap.test.ts	0	79
test/engine-parity/slug-normalize.test.ts	0	150
test/engine-parity/soak-counter-writes.test.ts	0	91
test/engine-parity/surfaced-reads.test.ts	0	208
test/engine-parity/timeline-add.test.ts	0	242
test/engine-parity/transaction-settings.test.ts	0	309
test/engine-parity/version-preimage.test.ts	0	170
test/engine-parity/wedged-reservation.test.ts	0	100
test/engine-parity/write-misc.test.ts	0	1545
test/explicit-skills-dir-readonly.test.ts	0	3
test/helpers/shadow-off-cost.ts	0	2
test/hold-page-id-migration.test.ts	0	3
test/migration-host-work-owed.test.ts	0	7
test/migrations-above-master-v334.test.ts	0	71
test/needs-rederive-migration-order.test.ts	0	148
test/persistence-journal-statements.test.ts	0	773
test/publication-concurrency-engine-kind.test.ts	0	30
test/refresh-barrier-state-audit.test.ts	0	22
test/rust-engine-transaction-lifetime.test.ts	0	57
test/rust-init-first-run-migrations.serial.test.ts	0	148
test/rust-skill-activation-serialized.test.ts	0	121
test/shared-skills-packaged-key-7734.test.ts	0	3
test/shared-skills-setup.test.ts	0	165
test/token-mint-shared-skills.test.ts	0	9
```

Hub units: src/core/engine-members/governance.ts (12); src/core/pglite-engine.ts (12); src/core/postgres-engine.ts (12); src/core/rust-engine/member-access.ts (12); src/core/rust-engine/members/persistence.ts (12); src/core/rust-engine/owner-ipc/typed-member-classes.ts (12); src/core/rust-engine/store-members/shared-skill-members.ts (21); src/shadow/write-map.ts (5); test/engine-parity/collate-persistence-a.test.ts (1); test/engine-parity/coverage.ts (12); test/engine-parity/fact-purge-commit.test.ts (1); test/engine-sql-caller-raw-sql-pins.test.ts (1); test/engine-surface-coverage.test.ts (12); test/helpers/postgres-engine-sql-cases.ts (12); test/shared-skills-catalog.test.ts (1)

### 9.1: Engine swap and shadow writes on the Rust engine

Depends on: 6.7. Files 59, hub units 27, A1 3878, test lines 1046.

```
changelog.d/checkpoint-receipt-order.md	0	0
changelog.d/fix-shadow-test-flakes.md	0	0
changelog.d/rust-engine-swap-refuse-managed.md	0	0
changelog.d/rust-lane-checkpoint-purge.md	0	0
changelog.d/rust-shadow-seed-exact-jsonb-numbers.md	0	0
changelog.d/shadow-lane-write-count.md	0	0
changelog.d/shadow-ledger-append-fault.md	0	0
changelog.d/vorflux-engine-swap-postgres.md	0	0
changelog.d/vorflux-engine-swap-run.md	0	0
changelog.d/vorflux-l11-sync-checkpoint.md	0	0
docs/architecture/key-files/engines-2-shadow.md	0	0
docs/architecture/key-files/shadow-seed.md	0	0
docs/guides/engine-swap.md	0	0
scripts/capability-refusal-rule.ts	95	0
src/commands/engine-shadow.ts	37	0
src/commands/engine-swap-failback.ts	175	0
src/commands/engine-swap.ts	426	0
src/core/engine-swap/capability.ts	75	0
src/core/engine-swap/checkpoint.ts	76	0
src/core/engine-swap/collation-report.ts	115	0
src/core/engine-swap/failback-copy.ts	283	0
src/core/engine-swap/failback-read.ts	345	0
src/core/engine-swap/failback.ts	285	0
src/core/engine-swap/fence.ts	100	0
src/core/engine-swap/gates.ts	76	0
src/core/engine-swap/pg-checkpoint.ts	191	0
src/core/engine-swap/plan.ts	218	0
src/core/engine-swap/readiness.ts	94	0
src/core/engine-swap/record.ts	156	0
src/core/engine-swap/refusals.ts	167	0
src/core/engine-swap/route.ts	111	0
src/core/engine-swap/run.ts	331	0
src/core/engine-swap/seed-gap-recheck.ts	97	0
src/core/engine-swap/source.ts	15	0
src/core/engine-swap/verify.ts	167	0
src/shadow/state.ts	11	0
src/shadow/write-bar.ts	232	0
test/capability-refusal-run-scoped.test.ts	0	84
test/doctor-capability-refusal.test.ts	0	75
test/e2e/shadow-off-cost.test.ts	0	2
test/e2e/shadow-seed.test.ts	0	11
test/engine-parity/sync-checkpoint.test.ts	0	108
test/engine-swap-collation-report.test.ts	0	96
test/engine-swap-failback-cli.test.ts	0	104
test/engine-swap-readiness.test.ts	0	10
test/helpers/failback-world.ts	0	170
test/helpers/shadow-checks-scenarios.ts	0	1
test/helpers/swap-ready-status.ts	0	29
test/import-capability-refusal.test.ts	0	20
test/rust-engine-shadow.serial.test.ts	0	5
test/rust-seed-gap-gate-rederive-guest.test.ts	0	127
test/shadow-bench.test.ts	0	3
test/shadow-epoch-running-build.test.ts	0	4
test/shadow-owed-window.test.ts	0	3
test/shadow-recall.test.ts	0	10
test/shadow-rechunk-chunk-ids.test.ts	0	74
test/shadow-rerun.test.ts	0	11
test/shadow-seed-pieces.test.ts	0	5
test/shadow-write-compare.test.ts	0	1
```

Hub units: src/core/error-registry.ts (13); test/engine-swap-cli.test.ts (14)

### 9.2: Engine swap and shadow writes on the Rust engine

Depends on: 8.7, 9.1. Files 65, hub units 0, A1 443, test lines 7162.

```
changelog.d/rust-engine-loud-refusals-search.md	0	0
docs/guides/write-refusals.md	0	0
src/core/engine-swap/policy.ts	22	0
src/shadow/adapter-files.ts	3	0
src/shadow/attach.ts	10	0
src/shadow/child.ts	20	0
src/shadow/config-held.ts	4	0
src/shadow/eligibility.ts	10	0
src/shadow/evidence.ts	1	0
src/shadow/follow-child.ts	13	0
src/shadow/follow-status.ts	4	0
src/shadow/ledger.ts	8	0
src/shadow/report.ts	2	0
src/shadow/seed-gaps.ts	21	0
src/shadow/wrapper.ts	31	0
src/shadow/write-map.ts	254	0
src/shadow/writer-observations.ts	40	0
test/e2e/shadow-lane-write-count.test.ts	0	116
test/e2e/shadow-managed-gate.test.ts	0	9
test/e2e/shadow-writer-eligibility.test.ts	0	111
test/engine-parity/extract-takes-reads.test.ts	0	241
test/engine-parity/facts-purge-sites.test.ts	0	783
test/engine-parity/facts-repair.test.ts	0	696
test/engine-parity/hidden-refusals.test.ts	0	126
test/engine-parity/page-purges.test.ts	0	54
test/engine-parity/search-caller-refusals.test.ts	0	193
test/engine-parity/take-held-rows.test.ts	0	118
test/engine-parity/unfenced-facts.test.ts	0	469
test/engine-swap-failback.test.ts	0	172
test/engine-swap-kill.serial.test.ts	0	172
test/engine-swap-managed-storage.test.ts	0	527
test/engine-swap-pg-fence.test.ts	0	203
test/engine-swap-pg-source.test.ts	0	149
test/engine-swap-policy-dec3.test.ts	0	117
test/engine-swap-policy-freeze.test.ts	0	24
test/engine-swap-refusals-s5b.test.ts	0	222
test/engine-swap-run-postgres.serial.test.ts	0	266
test/engine-swap-run.serial.test.ts	0	633
test/engine-swap-seed-block.test.ts	0	126
test/engine-swap-store-fence-owner.test.ts	0	105
test/engine-swap-write-bar.test.ts	0	518
test/fixtures/engine-swap-kill/child.ts	0	122
test/helpers/follow-rig.ts	0	8
test/helpers/shadow-follow-scenarios.ts	0	4
test/helpers/shadow-stable-harness.ts	0	1
test/helpers/shadow-write-compare-scenarios.ts	0	87
test/query-image-date-readiness.serial.test.ts	0	7
test/readiness-embedding-enablement.serial.test.ts	0	3
test/readiness-http-cost.test.ts	0	3
test/readiness.test.ts	0	7
test/rust-cli-parity.serial.test.ts	0	331
test/rust-engine-private-reads.test.ts	0	60
test/rust-engine-readiness-fix.test.ts	0	33
test/rust-engine-shadow-managed-gate.serial.test.ts	0	33
test/rust-engine-shadow.test.ts	0	2
test/rust-engine-snapshot-overlay.test.ts	0	82
test/rust-owner-ipc-codec.test.ts	0	35
test/shadow-eligibility-readiness.test.ts	0	36
test/shadow-follow-fingerprint-durability.test.ts	0	1
test/shadow-follow-seal.test.ts	0	12
test/shadow-follow-units.test.ts	0	4
test/shadow-process-bookkeeping-map.test.ts	0	72
test/shadow-seed-gaps.test.ts	0	15
test/shadow-writer-eligibility.test.ts	0	1
test/surfaced-reads-refusals.test.ts	0	53
```

### 9.3: Rust owner-process IPC, serve and CLI member enforcement

Depends on: 8.7. Files 85, hub units 136, A1 426, test lines 14274.

```
.github/workflows/rust-cli-parity.yml	0	0
changelog.d/ci-rust-cli-parity.md	0	0
changelog.d/enforced-member-put-rust.md	0	0
changelog.d/refusal-swallow-minions.md	0	0
changelog.d/refusal-swallow-ops.md	0	0
changelog.d/rust-owner-socket-confirming-reads-fix.md	0	0
changelog.d/rust-owner-socket-refuse-store-getters.md	0	0
changelog.d/vorflux-refusal-swallow-sites.md	0	0
scripts/bench-rust-owner.ts	36	0
src/cli/enforced-member.ts	43	0
src/cli/top-help.ts	1	0
src/commands/access-serves.ts	17	0
src/commands/serve-health.ts	7	0
src/commands/serve-http-clients.ts	3	0
src/commands/serve-http-mcp.ts	27	0
src/commands/serve-http-metrics.ts	2	0
src/commands/serve-http-webhooks.ts	8	0
src/commands/serve-http.ts	2	0
src/core/persistence/refusal-breaker.ts	2	0
src/core/rust-engine/owner-ipc/client.ts	10	0
src/core/rust-engine/owner-ipc/election.ts	30	0
src/core/rust-engine/owner-ipc/server.ts	143	0
src/mcp/source-preflight.ts	4	0
test/bench-rust-owner-cleanup.test.ts	0	60
test/capability-refusal-passthrough.test.ts	0	27
test/doctor-serve-build-drift.test.ts	0	2
test/enforced-member-folder-view.test.ts	0	62
test/engine-gateway.serial.test.ts	0	559
test/engine-parity/access-serves-rust-refusal.test.ts	0	148
test/engine-parity/access-tokens.test.ts	0	931
test/engine-parity/doctor-facts-trust.test.ts	0	248
test/engine-parity/enforced-member-reads.test.ts	0	231
test/engine-parity/fact-purge-members.test.ts	0	626
test/engine-parity/owner-fact-reads.test.ts	0	215
test/engine-parity/page-mutation-reads.test.ts	0	244
test/engine-parity/page-window-chunk-reads.test.ts	0	105
test/engine-parity/plain-member-writes.test.ts	0	95
test/engine-parity/private-reads-remote.test.ts	0	194
test/engine-parity/refusal-swallow-extract.test.ts	0	110
test/engine-parity/refusal-swallow-sources.test.ts	0	73
test/engine-parity/refusal-swallows-lane4.test.ts	0	88
test/engine-parity/remote-access-matrix.test.ts	0	354
test/engine-parity/search-refusal-swallows.test.ts	0	93
test/engine-parity/source-admin-writes.test.ts	0	162
test/engine-parity/source-scope-reads.test.ts	0	208
test/engine-parity/sync-admission-effects.test.ts	0	202
test/engine-parity/sync-pass-pages.test.ts	0	148
test/engine-parity/sync-run-reads.test.ts	0	157
test/engine-parity/worktree-terms.test.ts	0	218
test/fact-observed-date-read-policy.test.ts	0	4
test/google-status-linked-sources-refusal.serial.test.ts	0	70
test/helpers/owner-ipc-child.ts	0	2
test/http-transport.test.ts	0	46
test/mcp-stdio-source-preflight.test.ts	0	7
test/openclaw-skill-plugin-session-classes.serial.test.ts	0	607
test/openclaw-skill-plugin-session-state.serial.test.ts	0	452
test/openclaw-skill-plugin.serial.test.ts	0	2417
test/openclaw-skill-plugin.test.ts	0	0
test/page-trust-stamp-refusal.test.ts	0	82
test/refusal-swallow-self-upgrade.test.ts	0	86
test/repair-refusal-swallow.test.ts	0	68
test/row-trust-stamp-refusal.test.ts	0	43
test/rust-cli-put.test.ts	0	265
test/rust-cli-register-client.serial.test.ts	0	117
test/rust-cli-source-target.test.ts	0	138
test/rust-export.serial.test.ts	0	190
test/rust-owner-client-writes.serial.test.ts	0	434
test/rust-owner-clients.test.ts	0	38
test/rust-owner-failover.test.ts	0	159
test/rust-owner-ipc-orphans.test.ts	0	324
test/rust-owner-ipc-read-classes.test.ts	0	591
test/rust-owner-ipc-remote-mark-tools.test.ts	0	9
test/rust-owner-ipc-remote.test.ts	0	14
test/rust-owner-ipc.test.ts	0	408
test/rust-owner-notsent-rerun.serial.test.ts	0	174
test/rust-raw-read-refusal.serial.test.ts	0	113
test/rust-refusal-swallow-lane14.test.ts	0	174
test/rust-store-newer-format-refusal.test.ts	0	88
test/search-refusal-swallows.test.ts	0	64
test/serve-http-admin-tie-breaks.test.ts	0	125
test/serve-sync-runner.serial.test.ts	0	8
test/serve-transport-application-name.test.ts	0	60
test/shadow-follow-producer.test.ts	0	46
test/shadow-seed.test.ts	0	56
test/telemetry-capability-refusal.test.ts	0	147
```

Hub units: src/core/rust-engine.ts (3); src/core/rust-engine/owner-ipc/confirming-reads.ts (6); src/core/rust-engine/owner-ipc/routes.ts (5); test/engine-parity/chunks.test.ts (6); test/engine-parity/collate-doctor-persistence.test.ts (50); test/engine-parity/collate-persistence-b.test.ts (50); test/engine-parity/import-path.test.ts (1); test/engine-parity/segmented-callers.test.ts (15)

### 9.4: Remaining Rust engine callers, the Rust census and research docs

Depends on: 9.2, 9.3. Files 279, hub units 132, A1 2303, test lines 11851.

```
.gstack/pregate.json	0	0
CONTRIBUTING.md	0	0
INSTALL_FOR_AGENTS.md	0	0
behavior-changes.d/engine_swap_run_s5b.md	0	0
behavior-changes.d/read_commands_missing_store_rust.md	0	0
changelog.d/core-remove-without-raw-sql.md	0	0
changelog.d/mixed-set-forwarding-rust.md	0	0
changelog.d/pg-arms-32-shards-main-join.md	0	0
changelog.d/refusal-swallow-autopilot.md	0	0
changelog.d/rust-engine-capped-count-exact.md	0	0
changelog.d/rust-engine-ci-red-2.md	0	0
changelog.d/rust-engine-collate-outputs-parity-rust.md	0	0
changelog.d/rust-engine-d21-parity-first.md	0	0
changelog.d/rust-engine-drop-legacy-word-index.md	0	0
changelog.d/rust-engine-effect-claim.md	0	0
changelog.d/rust-engine-failed-upgrade-faults.md	0	0
changelog.d/rust-engine-keyed-lookups-2.md	0	0
changelog.d/rust-engine-keyed-lookups.md	0	0
changelog.d/rust-engine-lane6-output-gaps.md	0	0
changelog.d/rust-engine-migrate-status-rust.md	0	0
changelog.d/rust-engine-parity-space-harddelete.md	0	0
changelog.d/rust-engine-row40-rebuild-clock.md	0	0
changelog.d/rust-engine-sequence-order.md	0	0
changelog.d/rust-engine-tally-residuals.md	0	0
changelog.d/rust-engine-test-seed-stops-rust.md	0	0
changelog.d/rust-lane-hybrid-options.md	0	0
changelog.d/rust-lane-rebuild-path.md	0	0
changelog.d/rust-lane-small-options.md	0	0
changelog.d/rust-trunk-parity-fixes-ff4.md	0	0
changelog.d/vorflux-hard-delete-holds-rust.md	0	0
changelog.d/vorflux-l11-folder-stamp.md	0	0
changelog.d/vorflux-l11-owner-only-row-marks.md	0	0
changelog.d/vorflux-l11-ra1-confidence.md	0	0
changelog.d/vorflux-l11-stamp-callers.md	0	0
changelog.d/vorflux-lane-e-put-get.md	0	0
changelog.d/vorflux-row64-mirror-retype-rust.md	0	0
changelog.d/vorflux-rust-fold-prefold.md	0	0
changelog.d/vorflux-stored-spellings-rust.md	0	0
changelog.d/vorflux-swap-gap-recheck.md	0	0
docs/CLI_REFERENCE.md	0	0
docs/architecture/key-files/core-search-evidence.md	0	0
docs/ci-event-parity.md	0	0
docs/ci-guards.md	0	0
docs/contracts/public-surface.json	0	0
docs/designs/RUST_REFLEX_READS.md	0	0
docs/guides/error-codes.md	0	0
docs/guides/troubleshooting.md	0	0
docs/reference/engines-internals.md	0	0
docs/reference/error-codes-catalog.md	0	0
internal/archive/TODOS.md	0	0
internal/docs/designs/RUST_ENGINE.md	0	0
internal/docs/designs/rust-engine/multi-user-server.md	0	0
internal/docs/designs/rust-engine/status-inputs.json	0	0
internal/docs/designs/rust-engine/status.md	0	0
internal/docs/research/README.md	0	0
internal/docs/research/rust-census.json	0	0
internal/docs/research/rust-census.md	0	0
internal/docs/research/rust-cli-executeraw-map.md	0	0
internal/docs/research/rust-concurrency.md	0	0
internal/docs/research/rust-engine-raw-sql-gaps.md	0	0
internal/docs/research/rust-engine/brain-engine.md	0	0
internal/docs/research/rust-engine/cli.md	0	0
internal/docs/research/rust-engine/data/raw-sql-gaps.tsv	0	0
internal/docs/research/rust-engine/master-gaps-2026-11-18.md	0	0
internal/docs/research/rust-git-sync-refusals.md	0	0
internal/docs/research/rust-put-get-member-trace.md	0	0
internal/docs/research/rust-put-write-path.md	0	0
internal/docs/research/rust-refusal-swallow-triage.md	0	0
internal/docs/research/rust-refusal-swallow-triage.tsv	0	0
internal/docs/research/rust-repair-swap-report.md	0	0
rust/smoke/addon.ts	1	0
scripts/check-engine-sql-dynamic.ts	161	0
scripts/check-orphan-modules.mjs	0	0
scripts/engine-kind-branches-baseline.tsv	10	0
scripts/engine-raw-sql-baseline.tsv	223	0
scripts/function-size-baseline.tsv	2	0
scripts/guards-manifest.tsv	1	0
scripts/module-size-limits.tsv	25	0
scripts/run-verify-parallel.sh	22	0
scripts/rust-census/cases.ts	359	0
scripts/rust-census/census.ts	723	0
scripts/rust-census/member-pass.ts	122	0
scripts/rust-census/normalize.ts	103	0
scripts/rust-census/packages.ts	188	0
scripts/rust-census/trace-preload.ts	92	0
scripts/sharding.ts	3	0
src/commands/autopilot-daemon.ts	14	0
src/commands/autopilot-dispatch.ts	4	0
src/commands/autopilot-fanout.ts	14	0
src/commands/autopilot.ts	15	0
src/commands/calibration.ts	10	0
src/commands/call.ts	4	0
src/commands/code-def.ts	8	0
src/commands/code-refs.ts	1	0
src/commands/config.ts	7	0
src/commands/core.ts	4	0
src/commands/diag.ts	2	0
src/commands/engine-status.ts	4	0
src/commands/export.ts	2	0
src/commands/integrity.ts	13	0
src/commands/mcp-provision.ts	10	0
src/commands/migrate-needs-rederive.ts	3	0
src/commands/migrations/v0_32_2.ts	1	0
src/commands/orphans.ts	5	0
src/commands/quarantine.ts	1	0
src/commands/status.ts	14	0
src/commands/upgrade-restart.ts	4	0
src/commands/upgrade.ts	12	0
src/core/agent-output.ts	6	0
src/core/backfill-base.ts	12	0
src/core/backfill-effective-date.ts	6	0
src/core/brainstorm/orchestrator.ts	7	0
src/core/calibration/undo-wave.ts	8	0
src/core/cli-socket/peer-cred.ts	2	0
src/core/company-brain/evidence.ts	1	0
src/core/company-brain/status.ts	1	0
src/core/config-runtime-keys.ts	1	0
src/core/engine-construct.ts	11	0
src/core/engine-sql/field-usage.ts	1	0
src/core/export-publish.ts	1	0
src/core/export-snapshot.ts	6	0
src/core/health-memo.ts	2	0
src/core/item-failure.ts	1	0
src/core/maintenance/status.ts	2	0
src/core/owned-folder/remove.ts	6	0
src/core/people/synthesize.ts	1	0
src/core/planner-stats.ts	5	0
src/core/policy/store.ts	2	0
src/core/progress.ts	11	0
src/core/reindex-consent.ts	5	0
src/core/schema-missing-tables.ts	6	0
src/core/storage-manifest/adopt.ts	1	0
src/core/surface-audit.ts	5	0
src/core/url-clone.ts	6	0
test/advisor-cli.test.ts	0	5
test/advisor-core.test.ts	0	3
test/advisor-op-gate.test.ts	0	1
test/agent-journey-tier2.serial.test.ts	0	10
test/agent-output.test.ts	0	19
test/ai/unparseable-success-response-9466.test.ts	0	1
test/autopilot-fanout.test.ts	0	2
test/autopilot-git-pull-optout-6451.test.ts	0	0
test/backfill-base.test.ts	0	8
test/behavior-change-notice.test.ts	0	3
test/brain-audience-people.test.ts	0	16
test/calibration-cli.test.ts	0	21
test/check-resolvable-cli.test.ts	0	2
test/claw-test.slow.test.ts	0	10
test/cli-contract.test.ts	0	8
test/cli-flag-validation.test.ts	0	3
test/cli-options.test.ts	0	8
test/cli-pipe-truncation.test.ts	0	2
test/cli-socket.test.ts	0	3
test/community-wave-2026-11-30-core.test.ts	0	2
test/community-wave-2026-12-01.test.ts	0	4
test/config-set.test.ts	0	4
test/config-values-for-share.test.ts	0	125
test/connect-bearer.test.ts	0	7
test/contacts-phone-only-groups-6324.test.ts	0	2
test/corrective-containment.test.ts	0	11
test/cycle-synthesize-slug-collection.test.ts	0	1
test/dispatch-response-meta.serial.test.ts	0	14
test/doctor-calibration-checks.test.ts	0	24
test/doctor-status-set.test.ts	0	1
test/engine-guard-wiring.test.ts	0	56
test/engine-keyed-caches.test.ts	0	2
test/engine-parity-reset.test.ts	0	48
test/engine-parity/admin-http.test.ts	0	272
test/engine-parity/admin-unowned-http.test.ts	0	321
test/engine-parity/bench-save-repro.test.ts	0	125
test/engine-parity/bound-write.test.ts	0	197
test/engine-parity/caller-typed-reads.test.ts	0	517
test/engine-parity/cli-capabilities.test.ts	0	60
test/engine-parity/core-page-member-reads.test.ts	0	193
test/engine-parity/effect-claim-upkeep.test.ts	0	117
test/engine-parity/embed-stale-work.test.ts	0	332
test/engine-parity/export-bytes.test.ts	0	128
test/engine-parity/first-due.test.ts	0	85
test/engine-parity/floor-folder-rule.test.ts	0	69
test/engine-parity/forget-fence-path.test.ts	0	132
test/engine-parity/fts-german.test.ts	0	105
test/engine-parity/hard-delete-holds.test.ts	0	162
test/engine-parity/label-guard-tiers.test.ts	0	98
test/engine-parity/labelled-only-policy.test.ts	0	339
test/engine-parity/managed-write-scope.test.ts	0	213
test/engine-parity/mixed-set-forwarding.test.ts	0	92
test/engine-parity/oauth-clients.test.ts	0	561
test/engine-parity/oauth-dcr.test.ts	0	130
test/engine-parity/ontology-propose.test.ts	0	201
test/engine-parity/put-page-missing-link.test.ts	0	84
test/engine-parity/raw-sql.test.ts	0	22
test/engine-parity/reason-tombstones.test.ts	0	137
test/engine-parity/rechunk-chunk-ids.test.ts	0	116
test/engine-parity/refusal-swallow-health.test.ts	0	142
test/engine-parity/refusal-swallow-paths.test.ts	0	152
test/engine-parity/remember-members.test.ts	0	395
test/engine-parity/remote-links.test.ts	0	278
test/engine-parity/remote-policy.test.ts	0	67
test/engine-parity/repair-facts-previews-2.test.ts	0	291
test/engine-parity/repair-history-kinds.test.ts	0	547
test/engine-parity/repair-runner.test.ts	0	189
test/engine-parity/repair-takes-timeline.test.ts	0	304
test/engine-parity/repair-visibility-default.test.ts	0	163
test/engine-parity/request-index-states.test.ts	0	37
test/engine-parity/request-tools-persist.test.ts	0	71
test/engine-parity/snapshot-body-generation.test.ts	0	120
test/engine-parity/source-resolver-reads.test.ts	0	604
test/engine-parity/sync-requests.test.ts	0	121
test/engine-parity/transfer-git-durability.test.ts	0	118
test/engine-parity/unbound-claim.test.ts	0	122
test/engine-parity/unowned-refusal-sites.test.ts	0	95
test/engine-status.test.ts	0	16
test/enrich/evidence-refusal-no-raw-sql.test.ts	0	37
test/error-registry-brain-missing.test.ts	0	9
test/evidence-long-page.test.ts	0	3
test/file-upload-fail-closed.test.ts	0	13
test/fold-hook-noop-6712.test.ts	0	22
test/held-move-plan-typed-deadline.test.ts	0	75
test/helpers/cli-spawn.test.ts	0	22
test/hybrid-arm-rethrow.test.ts	0	20
test/init-env-detection.test.ts	0	12
test/last-retrieved.test.ts	0	12
test/minions/refusal-swallow-oneshot.test.ts	0	210
test/minions/refusal-swallow-worker.test.ts	0	245
test/openclaw-route.test.ts	0	2
test/ops-error-fixes-g3.test.ts	0	2
test/outside-wave-1e-small-fixes.test.ts	0	2
test/pathological/s-70-classifier-origin.test.ts	0	8
test/policy-carried-notes.test.ts	0	7
test/policy-enforcement.test.ts	0	12
test/postgres-engine-gauge-golden.test.ts	0	1
test/preparation-config-view.test.ts	0	36
test/progress.test.ts	0	24
test/publish-redact-unpushed-gst2988.test.ts	0	1
test/reason-trailers-gbra217.test.ts	0	23
test/reconcile-links-cli-reachability.test.ts	0	2
test/refusal-swallow-autopilot.test.ts	0	142
test/refusal-swallow-ops.test.ts	0	107
test/response-deferral.test.ts	0	1
test/rust-brain-migrate-commands.serial.test.ts	0	84
test/rust-census-first-diff.test.ts	0	65
test/rust-census-member-pass.test.ts	0	62
test/rust-census-normalize.test.ts	0	67
test/rust-engine-differential.test.ts	0	7
test/rust-engine-lock-owner.serial.test.ts	0	66
test/rust-engine-withdrawn-lead.test.ts	0	13
test/rust-init-db-only.serial.test.ts	0	123
test/rust-permanent-losses.test.ts	0	60
test/rust-zone-transitions-current.test.ts	0	16
test/schema-pack-type-conformance.test.ts	0	2
test/schema-pack/suggest.test.ts	0	7
test/scripts/run-verify-parallel.test.ts	0	59
test/scripts/sql-move-check.test.ts	0	7
test/setup-brain-layout-personal.test.ts	0	2
test/setup-verify-hardening.test.ts	0	3
test/shadow-evidence-child.test.ts	0	74
test/shared-exposure-routes.test.ts	0	2
test/shared-exposure-serves.test.ts	0	2
test/shared-skills-notice-fresh-brain.test.ts	0	8
test/skill-resolver-cli.test.ts	0	2
test/skill-resolver-packaging.test.ts	0	2
test/skillpack-flow.test.ts	0	10
test/skillpack-reference-strict-args.test.ts	0	2
test/skillpack-safe-update.test.ts	0	2
test/skillpack-scaffold-harness.test.ts	0	5
test/skillpack-sync-register-4831.test.ts	0	2
test/stats-request-abort.test.ts	0	2
test/stored-root-followups-7646.test.ts	0	7
test/supervisor.test.ts	0	3
test/surface-audit.test.ts	0	8
test/sync-timeout-cli-dispatch.test.ts	0	2
test/terminal-failure-metrics-6650.test.ts	0	3
test/tty-agent-suppression.test.ts	0	1
test/undo-wave.test.ts	0	27
test/unmanaged-push-every-site-gst2456.serial.test.ts	0	2
test/upgrade-restart-supervisors-8840-9483-9725.test.ts	0	6
test/value-card.test.ts	0	2
third-party/postgresql/NOTICE.md	0	0
third-party/snowball/NOTICE.md	0	0
```

Hub units: test/engine-parity/collate-command-listings.test.ts (20); test/engine-parity/collate-core-page-lists.test.ts (41); test/engine-parity/collate-slug-sources.test.ts (9); test/engine-parity/collate-store-listings.test.ts (51); test/engine-parity/hot-memory-meta.test.ts (2); test/engine-parity/refusal-swallow-sites.test.ts (4); test/rust-owner-ipc-confirming-reads.test.ts (5)

### C1-proof: Fresh `gbrain init --rust` proof test and its CI step (test and CI only)

Depends on: 5.1i. Files 1, hub units 0, A1 0, test lines 554.

```
test/rust-fresh-init-e2e.serial.test.ts	0	554
```

## 7. Hub files, split test files and trunk-only files

365 files are cut by unit, not by file. The cut tool writes, for each PR, the master text plus the units of that PR and every PR before it. Columns: file, PRs that add units (units per PR).

```
src/core/cli-flag-registry.generated.ts	5.1i (13)
src/core/engine-members/cycle-reads.ts	5.10 (4)
src/core/engine-members/decide.ts	5.1h (24), 5.1i (12), 5.10 (1), 6.8 (1)
src/core/engine-members/doctor-tallies.ts	5.1h (1), 5.2 (1), 6.8 (2)
src/core/engine-members/doctor.ts	5.1a (15), 5.1d (3), 5.1e (2), 5.1g (2), 5.1h (5), 5.2 (5), 5.6 (10), 5.7 (1), 5.8 (10), 5.10 (3), 6.1 (2), 6.4 (1), 6.7 (15), 6.8 (131), 7.2 (1), 7.4 (2)
src/core/engine-members/embed-stale.ts	5.1g (1), 5.1h (6), 5.4 (1), 6.3 (1), 8.2 (3)
src/core/engine-members/facts-statements.ts	5.1a (45), 5.1d (2), 5.1e (6), 5.1f (11), 5.1g (41), 5.1h (12), 5.2 (10), 5.6 (6), 5.7 (3), 5.8 (20), 5.10 (24), 6.1 (1), 6.7 (13), 6.8 (21), 7.1 (84), 7.2 (30), 7.3 (9), 7.4 (45), 8.1 (3), 8.5 (4)
src/core/engine-members/fence-projection.ts	5.1d (1), 5.1e (1), 5.1f (14), 5.10 (1), 6.7 (1), 7.2 (2)
src/core/engine-members/governance.ts	5.1a (1), 5.1d (2), 5.1e (2), 5.1g (1), 5.1h (6), 5.7 (4), 5.10 (8), 6.1 (1), 6.7 (8), 7.2 (2), 7.3 (4), 8.4 (1), 8.5 (8), 8.7 (12)
src/core/engine-members/handover-reads.ts	5.1d (1), 5.1e (2), 5.1g (6)
src/core/engine-members/jobs.ts	5.1e (3), 5.1f (7), 5.1g (5), 5.1h (9), 5.2 (6), 5.5 (1), 5.7 (1), 5.8 (1), 5.9 (10), 5.10 (53), 6.3 (66), 7.4 (1)
src/core/engine-members/ledgers.ts	5.1a (20), 5.1d (5), 5.1e (22), 5.1f (33), 5.1g (13), 5.1h (8), 5.6 (3), 5.7 (17), 5.10 (7), 6.1 (2), 6.3 (5), 6.4 (2), 7.3 (2), 8.3 (9), 8.5 (16)
src/core/engine-members/list-reads.ts	5.1a (3), 5.1f (1), 5.1h (9), 5.3 (24)
src/core/engine-members/mentions.ts	5.1g (1), 5.1h (1), 6.1 (29), 6.2 (8)
src/core/engine-members/persistence.ts	5.1a (80), 5.1d (2), 5.1g (9), 5.1h (21), 5.2 (11), 5.3 (1), 5.7 (17), 5.8 (20), 5.10 (23), 6.1 (1), 6.3 (1), 6.4 (1), 6.5 (7), 6.6 (3), 6.7 (17), 7.2 (7), 7.4 (6), 8.1 (16), 8.3 (2)
src/core/engine-members/question-reads.ts	8.5 (12)
src/core/engine-members/read-statements.ts	5.1a (8), 5.1d (4), 5.1e (3), 5.1f (9), 5.1g (6), 5.1h (9), 5.1i (1), 5.3 (20), 5.4 (4), 5.6 (1), 5.7 (2), 5.8 (4), 5.9 (6), 5.10 (3), 6.1 (28), 6.7 (25), 6.8 (6), 7.5 (6), 7.6 (5), 8.1 (3), 8.2 (25), 8.3 (1), 8.5 (4), 8.6 (27)
src/core/engine-members/segmented-writes.ts	5.1f (1), 5.1g (15), 5.1h (2), 5.4 (3)
src/core/engine-members/surfaced-reads.ts	5.1h (5), 5.7 (6)
src/core/engine-sql/access-setup.ts	5.1a (2), 5.1d (1), 5.1e (9), 5.1g (12), 5.1h (38)
src/core/engine-sql/entity-reads.ts	5.1d (14), 5.1e (6), 5.1f (11), 5.1g (86), 5.1h (43)
src/core/engine-sql/facts-cycle.ts	5.1a (12), 5.1e (173)
src/core/engine-sql/fence-repair-records.ts	5.1a (7), 5.1h (3)
src/core/engine-sql/generation-repair.ts	5.1a (30), 6.5 (35)
src/core/engine-sql/persistence-claims.ts	5.1a (104), 5.1f (3), 5.1g (4), 5.1h (3)
src/core/engine-sql/persistence-idle-probe.ts	5.1a (24)
src/core/engine-sql/source-archive.ts	5.1d (13), 5.1h (13)
src/core/engine-sql/sources.ts	5.1a (35), 5.1d (6), 5.1e (4), 5.1f (17), 5.1g (16), 5.1h (45)
src/core/engine-sql/take-proposals.ts	5.1a (2), 5.1f (2), 5.9 (63)
src/core/engine-sql/write-misc.ts	5.1a (6), 5.1g (3), 5.1h (24)
src/core/engine.ts	5.1a (38), 5.1d (10), 5.1e (12), 5.1f (14), 5.1g (38), 5.1h (85), 5.1i (18), 5.2 (3), 5.3 (31), 5.4 (27), 5.5 (1), 5.6 (24), 5.7 (6), 5.8 (22), 5.10 (44), 6.1 (38), 6.2 (1), 6.3 (7), 6.4 (14), 6.5 (3), 6.7 (44), 6.8 (3), 7.2 (10), 7.3 (5), 7.4 (2), 7.5 (24), 8.1 (7), 8.2 (1), 8.3 (27), 8.5 (26)
src/core/pglite-engine.ts	5.1a (191), 5.1c (2), 5.1d (28), 5.1e (51), 5.1f (84), 5.1g (133), 5.1h (122), 5.1i (7), 5.2 (36), 5.3 (59), 5.4 (31), 5.5 (2), 5.6 (44), 5.7 (55), 5.8 (76), 5.9 (16), 5.10 (165), 6.1 (102), 6.2 (9), 6.3 (80), 6.4 (18), 6.5 (10), 6.6 (3), 6.7 (123), 6.8 (164), 7.1 (84), 7.2 (52), 7.3 (20), 7.4 (56), 7.5 (30), 7.6 (5), 8.1 (29), 8.2 (30), 8.3 (39), 8.4 (1), 8.5 (64), 8.6 (27), 8.7 (12)
src/core/pglite-fresh-schema.generated.ts	5.1a (2)
src/core/pglite-schema.generated.ts	5.1a (1)
src/core/postgres-engine.ts	5.1a (199), 5.1d (30), 5.1e (55), 5.1f (85), 5.1g (134), 5.1h (135), 5.1i (70), 5.2 (36), 5.3 (59), 5.4 (31), 5.5 (2), 5.6 (44), 5.7 (55), 5.8 (76), 5.9 (16), 5.10 (166), 6.1 (102), 6.2 (10), 6.3 (80), 6.4 (18), 6.5 (10), 6.6 (3), 6.7 (124), 6.8 (164), 7.1 (84), 7.2 (52), 7.3 (20), 7.4 (56), 7.5 (30), 7.6 (5), 8.1 (29), 8.2 (29), 8.3 (39), 8.4 (1), 8.5 (64), 8.6 (27), 8.7 (12)
src/core/rust-engine.ts	5.1a (6), 5.1h (4), 5.1i (2), 5.2 (1), 8.2 (1), 9.3 (3)
src/core/rust-engine/member-access.ts	5.1a (220), 5.1d (26), 5.1e (31), 5.1f (69), 5.1g (118), 5.1h (133), 5.1i (3), 5.2 (42), 5.3 (75), 5.4 (35), 5.5 (5), 5.6 (71), 5.7 (54), 5.8 (79), 5.9 (6), 5.10 (128), 6.1 (109), 6.2 (10), 6.3 (211), 6.4 (25), 6.5 (14), 6.6 (3), 6.7 (124), 6.8 (163), 7.1 (84), 7.2 (54), 7.3 (70), 7.4 (56), 7.5 (30), 7.6 (5), 8.1 (44), 8.2 (32), 8.3 (50), 8.4 (2), 8.5 (93), 8.6 (31), 8.7 (12)
src/core/rust-engine/members.ts	5.1a (11), 5.1d (2), 5.1e (1), 5.1f (3), 5.1g (1), 5.1h (40), 5.1i (270), 5.3 (15), 5.4 (2), 5.6 (1), 5.10 (1), 6.1 (2), 6.2 (3), 6.4 (2), 6.7 (1), 8.1 (2), 8.2 (7), 8.4 (1), 8.5 (2), 8.6 (2)
src/core/rust-engine/members/access.ts	5.1a (1), 5.1d (2), 5.1e (5), 5.1f (18), 5.1g (23), 5.1h (8), 5.1i (1), 5.5 (1), 5.6 (3), 5.7 (13)
src/core/rust-engine/members/content.ts	5.1a (8), 5.1e (4), 5.1f (4), 5.1g (21), 5.1h (16), 5.1i (94), 5.2 (3), 5.3 (25), 5.4 (6), 5.6 (4), 5.8 (2), 5.10 (2), 6.1 (39), 6.2 (4), 6.3 (1), 6.7 (13), 6.8 (32), 7.2 (1), 7.3 (2), 7.4 (1), 7.5 (8), 8.1 (3), 8.2 (17)
src/core/rust-engine/members/cycle.ts	5.1g (4), 5.1i (5), 5.7 (4), 5.10 (26), 8.2 (1), 8.5 (20)
src/core/rust-engine/members/doctor.ts	5.1a (14), 5.1d (3), 5.1e (2), 5.1g (2), 5.1h (5), 5.2 (5), 5.6 (10), 5.7 (1), 5.8 (8), 5.10 (3), 6.1 (2), 6.4 (1), 6.7 (9), 6.8 (104), 7.2 (1)
src/core/rust-engine/members/facts.ts	5.1a (47), 5.1d (8), 5.1e (8), 5.1f (21), 5.1g (39), 5.1h (13), 5.1i (85), 5.3 (1), 5.4 (1), 5.6 (1), 5.7 (5), 5.8 (21), 5.10 (35), 6.1 (2), 6.7 (23), 6.8 (21), 7.1 (84), 7.2 (34), 7.3 (13), 7.4 (46), 8.1 (1), 8.3 (1), 8.4 (1), 8.5 (15)
src/core/rust-engine/members/foundation.ts	5.1a (6), 5.1i (15)
src/core/rust-engine/members/jobs.ts	5.1d (4), 5.1e (21), 5.1f (22), 5.1g (12), 5.1h (9), 5.1i (6), 5.5 (1), 5.7 (2), 5.8 (1), 5.9 (10), 5.10 (57), 6.3 (76), 7.4 (1), 8.5 (4)
src/core/rust-engine/members/ledgers.ts	5.1a (21), 5.1e (4), 5.1f (11), 5.1g (2), 5.1h (29), 5.1i (28), 5.2 (6), 5.4 (4), 5.8 (3), 5.10 (6), 6.7 (23), 6.8 (4), 7.3 (2), 7.4 (1), 7.5 (6), 7.6 (5), 8.1 (2), 8.2 (17), 8.3 (1), 8.5 (16), 8.6 (27)
src/core/rust-engine/members/pages.ts	5.1a (32), 5.1d (5), 5.1e (5), 5.1f (8), 5.1g (17), 5.1h (37), 5.1i (83), 5.2 (1), 5.3 (49), 5.4 (20), 5.6 (19), 5.7 (2), 5.8 (17), 5.9 (6), 5.10 (3), 6.1 (61), 6.2 (8), 6.3 (1), 6.4 (4), 6.5 (5), 6.7 (38), 6.8 (3), 7.2 (9), 7.3 (3), 7.4 (1), 7.5 (16), 8.1 (7), 8.3 (20), 8.5 (11)
src/core/rust-engine/members/persistence.ts	5.1a (71), 5.1d (1), 5.1e (2), 5.1f (1), 5.1g (13), 5.1h (35), 5.1i (7), 5.2 (21), 5.6 (6), 5.7 (19), 5.8 (20), 5.10 (23), 6.3 (1), 6.4 (13), 6.5 (5), 6.6 (3), 6.7 (15), 7.2 (7), 7.4 (6), 8.1 (18), 8.7 (12)
src/core/rust-engine/members/records.ts	5.1d (3), 5.1e (1), 5.1f (1), 5.1g (1), 5.1h (10), 5.1i (41), 5.4 (2), 5.6 (2), 5.7 (10), 5.8 (4), 5.10 (11), 6.3 (1), 6.4 (2), 6.7 (2), 8.2 (1), 8.3 (17), 8.4 (1), 8.6 (2)
src/core/rust-engine/owner-ipc/confirming-reads.ts	5.1a (4), 5.1d (1), 5.1e (1), 5.1f (3), 5.1g (1), 5.1h (14), 5.1i (246), 5.3 (8), 5.4 (2), 5.7 (1), 5.8 (1), 5.10 (1), 6.7 (1), 6.8 (1), 7.3 (1), 9.3 (6)
src/core/rust-engine/owner-ipc/routes.ts	5.1a (3), 5.1g (5), 5.1h (3), 6.1 (1), 6.7 (1), 8.2 (1), 9.3 (5)
src/core/rust-engine/owner-ipc/typed-member-classes.ts	5.1a (198), 5.1d (25), 5.1e (52), 5.1f (85), 5.1g (134), 5.1h (135), 5.1i (246), 5.2 (36), 5.3 (68), 5.4 (33), 5.5 (2), 5.6 (44), 5.7 (56), 5.8 (76), 5.9 (16), 5.10 (170), 6.1 (101), 6.2 (9), 6.3 (80), 6.4 (18), 6.5 (10), 6.6 (3), 6.7 (123), 6.8 (165), 7.1 (84), 7.2 (52), 7.3 (20), 7.4 (56), 7.5 (30), 7.6 (5), 8.1 (29), 8.2 (28), 8.3 (39), 8.4 (1), 8.5 (64), 8.6 (27), 8.7 (12)
src/core/rust-engine/owner-ipc/whole-op.ts	5.4 (68), 8.6 (1)
src/core/rust-engine/store-members/access-grants.ts	5.1d (1), 5.1e (1), 5.1f (1), 5.1g (1), 5.1h (1), 5.7 (2)
src/core/rust-engine/store-members/access-members.ts	5.1d (13), 5.1e (3), 5.1f (1), 5.1g (12), 5.1h (7), 5.5 (5)
src/core/rust-engine/store-members/access-policy.ts	5.1d (1), 5.1e (1), 5.1f (16), 5.7 (1)
src/core/rust-engine/store-members/access-read-log.ts	5.7 (6)
src/core/rust-engine/store-members/access-setup.ts	5.1e (4), 5.1f (2), 5.7 (13)
src/core/rust-engine/store-members/alias-orphans.ts	5.4 (2)
src/core/rust-engine/store-members/belief-ledger.ts	5.1a (6), 8.5 (18)
src/core/rust-engine/store-members/belief-purge-ledger.ts	5.1a (15)
src/core/rust-engine/store-members/belief-purge.ts	5.1a (3), 6.7 (1), 7.3 (5)
src/core/rust-engine/store-members/brief-reads.ts	5.9 (9)
src/core/rust-engine/store-members/budget-ledger.ts	5.10 (5)
src/core/rust-engine/store-members/calibration-profiles.ts	5.10 (1), 6.8 (1), 8.3 (3)
src/core/rust-engine/store-members/checkpoint-validation.ts	5.1a (6)
src/core/rust-engine/store-members/chronicle-events.ts	5.10 (15)
src/core/rust-engine/store-members/chronicle-ledger.ts	5.10 (15)
src/core/rust-engine/store-members/chunk-queries.ts	5.1h (1), 5.2 (12), 5.3 (30)
src/core/rust-engine/store-members/cli-entities.ts	5.1d (3), 5.1f (1), 5.1g (1), 5.7 (1), 5.10 (1), 6.1 (26)
src/core/rust-engine/store-members/cli-reads-export.ts	5.1a (2), 5.1d (1), 5.1f (2), 5.3 (10)
src/core/rust-engine/store-members/cli-reads-import.ts	5.1a (1), 5.1f (1), 5.1h (1), 5.8 (2), 6.1 (3), 6.7 (1), 8.1 (1), 8.3 (3)
src/core/rust-engine/store-members/cli-reads-ops.ts	5.1a (2), 5.3 (7)
src/core/rust-engine/store-members/cli-sources.ts	5.1a (4), 5.1e (2), 5.1f (1), 5.1h (2), 5.8 (3), 6.3 (1), 6.4 (2), 6.7 (3), 7.3 (2), 8.3 (11)
src/core/rust-engine/store-members/concept-rebuild.ts	5.1g (1), 5.1h (1), 6.7 (9)
src/core/rust-engine/store-members/config.ts	5.1a (1), 5.2 (5)
src/core/rust-engine/store-members/connect-gate.ts	5.1d (1), 5.2 (3)
src/core/rust-engine/store-members/content-setup.ts	5.1h (2)
src/core/rust-engine/store-members/contradictions.ts	8.5 (2)
src/core/rust-engine/store-members/cycle-reads.ts	5.10 (4)
src/core/rust-engine/store-members/derivation-trust.ts	5.10 (4)
src/core/rust-engine/store-members/derived-generations.ts	5.1a (4), 5.1h (2), 5.10 (4), 6.6 (3), 7.2 (4), 7.4 (4), 8.1 (16)
src/core/rust-engine/store-members/doctor-acc.ts	5.1d (4), 5.1g (1), 5.1h (1), 5.6 (1), 5.8 (3), 5.10 (2), 6.8 (31)
src/core/rust-engine/store-members/doctor-brain.ts	6.8 (9)
src/core/rust-engine/store-members/doctor-checkpoints.ts	5.1a (4), 5.1g (1), 5.2 (1), 6.4 (1), 6.7 (5), 6.8 (7)
src/core/rust-engine/store-members/doctor-derived.ts	5.1a (13), 5.1f (1), 5.1g (1), 5.1h (1), 5.2 (1), 5.7 (1), 6.8 (35)
src/core/rust-engine/store-members/doctor-facts-trust.ts	5.1g (1), 5.1h (2), 6.8 (5)
src/core/rust-engine/store-members/doctor-join.ts	5.1d (2), 5.1e (2), 5.8 (5), 6.8 (2)
src/core/rust-engine/store-members/doctor-pages.ts	6.1 (3), 6.8 (18)
src/core/rust-engine/store-members/doctor-persistence.ts	5.1a (3), 5.8 (2), 6.7 (6), 6.8 (28)
src/core/rust-engine/store-members/doctor-search.ts	5.2 (3), 6.8 (10)
src/core/rust-engine/store-members/doctor-sources.ts	5.1d (9), 5.1e (1), 5.1f (10), 5.1g (24), 5.1h (1), 6.8 (6)
src/core/rust-engine/store-members/doctor-sync.ts	6.8 (4)
src/core/rust-engine/store-members/doctor-tallies.ts	5.2 (2), 6.8 (5)
src/core/rust-engine/store-members/doctor-terminal.ts	6.7 (7)
src/core/rust-engine/store-members/dream-config.ts	5.1g (3), 5.10 (2)
src/core/rust-engine/store-members/dream-cycle.ts	5.1g (1), 5.7 (4), 5.10 (24)
src/core/rust-engine/store-members/dream-journal.ts	5.10 (3)
src/core/rust-engine/store-members/edge-proposals.ts	8.5 (20)
src/core/rust-engine/store-members/effect-scans.ts	5.1g (1), 5.1h (2), 6.5 (11)
src/core/rust-engine/store-members/effect-worker.ts	5.1a (2), 5.1g (1), 5.1h (10), 6.3 (6)
src/core/rust-engine/store-members/embed-stale-work.ts	5.1g (2), 5.1h (5), 5.4 (1), 6.3 (1), 8.2 (3)
src/core/rust-engine/store-members/embedding-catalog.ts	5.1g (2), 5.1h (4), 6.8 (4), 7.1 (4), 8.2 (7)
src/core/rust-engine/store-members/engine-migration.ts	5.2 (18)
src/core/rust-engine/store-members/entity-identities.ts	5.7 (6), 6.1 (5)
src/core/rust-engine/store-members/eval-harness-reads.ts	8.2 (11)
src/core/rust-engine/store-members/extract-bookkeeping.ts	6.8 (8), 8.1 (2)
src/core/rust-engine/store-members/fact-pool.ts	5.1d (2)
src/core/rust-engine/store-members/fact-relink-attempts.ts	6.8 (5)
src/core/rust-engine/store-members/fact-relink-writes.ts	7.1 (5)
src/core/rust-engine/store-members/fact-text-repair.ts	7.4 (10)
src/core/rust-engine/store-members/fact-visibility.ts	5.1a (8)
src/core/rust-engine/store-members/facts-backstop.ts	6.7 (2)
src/core/rust-engine/store-members/facts-conversation.ts	6.8 (4), 7.1 (28)
src/core/rust-engine/store-members/facts-cycle-fence.ts	7.1 (11)
src/core/rust-engine/store-members/facts-cycle.ts	5.1a (3), 5.1g (1), 5.10 (3), 6.1 (1), 6.7 (1), 7.1 (7)
src/core/rust-engine/store-members/facts-doctor.ts	6.8 (13)
src/core/rust-engine/store-members/facts-held.ts	7.1 (20)
src/core/rust-engine/store-members/facts-phantom.ts	5.10 (13), 7.1 (2)
src/core/rust-engine/store-members/facts-purge.ts	5.1a (21), 5.1f (1), 5.1g (2), 6.7 (9), 7.1 (4), 7.2 (9), 7.3 (11)
src/core/rust-engine/store-members/facts-recall.ts	5.1e (7), 5.1f (7), 6.7 (1), 7.1 (4)
src/core/rust-engine/store-members/facts-remember.ts	5.1a (3), 6.7 (2), 7.2 (11), 7.4 (1), 8.5 (7)
src/core/rust-engine/store-members/facts-repair.ts	5.1g (2), 5.8 (3), 6.7 (1), 7.2 (6), 7.3 (2), 7.4 (24)
src/core/rust-engine/store-members/facts-rest.ts	7.1 (9)
src/core/rust-engine/store-members/facts-trust-owner.ts	5.10 (4), 8.5 (1)
src/core/rust-engine/store-members/facts-trust-reads.ts	6.8 (5), 7.2 (1)
src/core/rust-engine/store-members/facts-trust.ts	5.1d (3), 5.1e (5), 5.1h (1), 5.6 (1), 7.2 (2)
src/core/rust-engine/store-members/facts-write-path.ts	5.1a (3), 6.8 (1), 7.1 (1), 7.2 (14)
src/core/rust-engine/store-members/fence-census.ts	5.1a (11), 5.10 (1), 7.2 (1)
src/core/rust-engine/store-members/fence-holds.ts	5.1a (2), 7.2 (4)
src/core/rust-engine/store-members/fence-projection.ts	5.1d (1), 5.1e (3), 5.1f (14), 5.10 (1), 6.7 (1), 7.2 (2)
src/core/rust-engine/store-members/fence-repair-records.ts	5.1a (8), 7.4 (3)
src/core/rust-engine/store-members/file-claims.ts	5.1g (2)
src/core/rust-engine/store-members/files-ops.ts	5.10 (6), 8.3 (19)
src/core/rust-engine/store-members/files-sources.ts	8.3 (3)
src/core/rust-engine/store-members/git-gap-census.ts	8.3 (9)
src/core/rust-engine/store-members/git-holds.ts	5.1a (1), 7.4 (1)
src/core/rust-engine/store-members/graduation-catalog.ts	5.1h (4), 6.7 (2)
src/core/rust-engine/store-members/graduation-drain.ts	6.7 (9)
src/core/rust-engine/store-members/guest-notes.ts	5.8 (7)
src/core/rust-engine/store-members/guest-sources.ts	5.8 (2)
src/core/rust-engine/store-members/handover-reads.ts	5.1e (2), 5.1g (6)
src/core/rust-engine/store-members/head-blocker.ts	8.3 (5)
src/core/rust-engine/store-members/housekeeping.ts	5.1a (4), 5.1g (4), 5.1h (1), 5.2 (13)
src/core/rust-engine/store-members/import-members.ts	5.1i (1), 6.7 (2), 8.3 (4)
src/core/rust-engine/store-members/index.ts	5.1a (41), 5.1d (9), 5.1e (11), 5.1f (3), 5.1g (20), 5.1h (14), 5.1i (2), 5.2 (4), 5.3 (2), 5.4 (4), 5.6 (5), 5.7 (5), 5.8 (7), 5.9 (1), 5.10 (12), 6.1 (3), 6.3 (2), 6.4 (1), 6.7 (9), 6.8 (6), 7.1 (5), 7.2 (2), 7.3 (5), 7.4 (3), 7.5 (1), 8.1 (1), 8.2 (2), 8.3 (3), 8.5 (5)
src/core/rust-engine/store-members/jobs-access-tokens.ts	5.1d (1), 5.1e (6), 5.1f (9), 5.1g (8), 5.7 (1), 6.3 (4)
src/core/rust-engine/store-members/jobs-checks.ts	5.10 (2), 6.3 (11)
src/core/rust-engine/store-members/jobs-client-grants.ts	5.1d (2), 5.1e (6), 5.1f (2), 5.1g (1), 5.7 (1), 5.10 (1)
src/core/rust-engine/store-members/jobs-health.ts	5.1h (1), 6.3 (2)
src/core/rust-engine/store-members/jobs-oauth-clients.ts	5.1a (1), 5.1e (2), 5.1f (3), 5.1g (4), 5.5 (30)
src/core/rust-engine/store-members/jobs-oauth-revocation.ts	5.1e (5), 5.10 (3)
src/core/rust-engine/store-members/jobs-queue.ts	5.10 (53), 6.3 (13)
src/core/rust-engine/store-members/jobs-spend-log.ts	5.8 (1), 5.10 (1), 6.3 (7)
src/core/rust-engine/store-members/jobs-spend.ts	5.10 (2), 6.3 (6)
src/core/rust-engine/store-members/jobs-status.ts	6.3 (14)
src/core/rust-engine/store-members/jobs-subagent.ts	5.10 (7), 6.3 (11)
src/core/rust-engine/store-members/jobs-wake.ts	5.1d (1), 5.1e (8), 5.1f (7), 5.1g (2), 5.9 (11)
src/core/rust-engine/store-members/jobs.ts	5.10 (28), 6.3 (32)
src/core/rust-engine/store-members/label-door.ts	5.1f (2), 5.1g (2), 5.1h (3), 5.10 (1)
src/core/rust-engine/store-members/label-repair-reads.ts	7.4 (4)
src/core/rust-engine/store-members/link-queries.ts	5.1e (1), 5.3 (10), 6.1 (37)
src/core/rust-engine/store-members/link-temporal.ts	5.1d (1), 5.1e (2), 5.1g (6), 5.6 (4), 6.1 (27)
src/core/rust-engine/store-members/list-reads.ts	5.1a (3), 5.1e (1), 5.1f (1), 5.1h (8), 5.3 (25)
src/core/rust-engine/store-members/loop-mutes.ts	5.10 (9)
src/core/rust-engine/store-members/lost-fence-reads.ts	7.2 (12)
src/core/rust-engine/store-members/managed-sync-orphans.ts	6.7 (73), 7.5 (2), 8.3 (1)
src/core/rust-engine/store-members/memory-mutation-reads.ts	5.1a (2), 5.1g (1), 6.7 (4), 8.2 (7)
src/core/rust-engine/store-members/mention-pass.ts	5.1f (2), 5.1g (1), 5.1h (1), 6.1 (29), 6.2 (9)
src/core/rust-engine/store-members/noop-settle.ts	5.1g (3), 5.1h (1)
src/core/rust-engine/store-members/notifier.ts	5.1g (1), 5.1h (9), 6.4 (14)
src/core/rust-engine/store-members/ontology-repair.ts	5.1d (25), 7.4 (1)
src/core/rust-engine/store-members/ontology.ts	5.10 (2), 8.1 (1)
src/core/rust-engine/store-members/op-checkpoint.ts	5.1a (3), 5.1h (4), 5.8 (1), 6.4 (1), 6.5 (12)
src/core/rust-engine/store-members/open-loops.ts	5.10 (5)
src/core/rust-engine/store-members/owner-scans.ts	5.1a (3), 5.1g (1), 5.8 (1)
src/core/rust-engine/store-members/page-body.ts	5.1h (1), 5.3 (9)
src/core/rust-engine/store-members/page-extraction-state.ts	8.1 (5)
src/core/rust-engine/store-members/page-mutation-reads.ts	5.1f (1), 5.1g (1), 5.1h (1), 5.3 (5)
src/core/rust-engine/store-members/page-ops.ts	5.1h (1), 5.3 (24), 5.4 (12)
src/core/rust-engine/store-members/page-purge-holds.ts	5.1e (2), 5.1f (1), 5.1g (3)
src/core/rust-engine/store-members/page-purge-journal.ts	5.1a (7)
src/core/rust-engine/store-members/page-purge-scrubs.ts	5.1a (4)
src/core/rust-engine/store-members/page-purge-sweep.ts	5.1d (2), 5.1e (3), 5.1g (9), 6.7 (1), 7.3 (3)
src/core/rust-engine/store-members/page-purge.ts	5.1f (1), 5.1g (12), 6.7 (5)
src/core/rust-engine/store-members/page-view-digests.ts	5.6 (3)
src/core/rust-engine/store-members/page-visibility.ts	5.1a (5), 5.1h (1), 5.8 (2)
src/core/rust-engine/store-members/persistence-admission.ts	5.1a (5)
src/core/rust-engine/store-members/pinned-questions.ts	8.5 (3)
src/core/rust-engine/store-members/private-provenance.ts	5.1a (37), 5.1g (3), 5.1h (7)
src/core/rust-engine/store-members/projection-rebuild.ts	5.1f (1), 5.1g (1), 5.1h (3), 5.2 (11), 5.6 (6), 8.1 (16)
src/core/rust-engine/store-members/purge-effects.ts	5.1g (2), 7.3 (2)
src/core/rust-engine/store-members/purge-plan.ts	5.1a (8), 7.3 (52)
src/core/rust-engine/store-members/purge-receipt.ts	5.1a (10)
src/core/rust-engine/store-members/question-reads.ts	8.5 (2)
src/core/rust-engine/store-members/remediation-records.ts	7.4 (2)
src/core/rust-engine/store-members/repair-applies.ts	5.8 (7), 6.7 (1), 7.3 (3), 7.4 (10)
src/core/rust-engine/store-members/repair-bookkeeping.ts	5.8 (1), 6.7 (8)
src/core/rust-engine/store-members/repair-fence-scans.ts	7.5 (5)
src/core/rust-engine/store-members/repair-page-reads.ts	6.7 (4), 6.8 (3), 7.5 (2)
src/core/rust-engine/store-members/repair-page-scans.ts	5.1g (2), 5.4 (2), 6.7 (3), 7.3 (1), 7.5 (3)
src/core/rust-engine/store-members/repair-plan-scans.ts	5.1e (1), 5.1f (1), 5.8 (1), 6.7 (3), 7.5 (5)
src/core/rust-engine/store-members/retention-purge.ts	5.1e (1), 5.1f (1), 5.1g (10), 5.1h (6)
src/core/rust-engine/store-members/retrieval-feedback.ts	5.1d (3), 8.5 (1)
src/core/rust-engine/store-members/schema-detect.ts	5.1h (6)
src/core/rust-engine/store-members/secret-store.ts	5.7 (18), 5.8 (15)
src/core/rust-engine/store-members/segmented-writes.ts	5.1f (1), 5.1g (16), 5.1h (5), 5.4 (5)
src/core/rust-engine/store-members/session-state.ts	5.1h (5), 5.7 (3)
src/core/rust-engine/store-members/shared-skill-members.ts	5.1d (4), 5.1e (1), 5.1f (1), 5.1g (1), 5.1h (5), 8.7 (21)
src/core/rust-engine/store-members/slug-spelling-repair.ts	5.6 (10)
src/core/rust-engine/store-members/source-archive.ts	5.1d (1), 5.1e (2), 7.3 (4)
src/core/rust-engine/store-members/source-movement.ts	6.7 (2)
src/core/rust-engine/store-members/sources.ts	5.1a (1), 5.1g (1), 5.2 (1), 5.4 (1), 5.7 (1), 6.7 (3), 8.4 (1)
src/core/rust-engine/store-members/stats.ts	5.1g (1), 5.1h (15)
src/core/rust-engine/store-members/sweep-reads.ts	6.1 (2), 6.4 (2)
src/core/rust-engine/store-members/sync-hold-store.ts	5.1a (38), 5.1e (1), 6.7 (3), 8.3 (1)
src/core/rust-engine/store-members/sync-run-reads.ts	5.1a (3), 6.7 (2)
src/core/rust-engine/store-members/sync-status-reads.ts	5.8 (15), 6.7 (16)
src/core/rust-engine/store-members/tail-reads.ts	5.6 (15)
src/core/rust-engine/store-members/take-proposals.ts	5.1f (1), 8.5 (1), 8.6 (17)
src/core/rust-engine/store-members/takes-reads.ts	5.1a (1), 5.1e (1), 5.1f (5), 5.1h (1), 5.4 (1), 5.8 (2), 5.10 (1), 6.7 (5), 6.8 (2), 7.5 (6), 7.6 (5), 8.3 (1), 8.5 (1), 8.6 (16)
src/core/rust-engine/store-members/takes.ts	5.1f (1), 5.10 (1), 8.6 (11)
src/core/rust-engine/store-members/telemetry.ts	5.1d (4), 5.1e (1), 5.1f (1), 5.1h (2), 5.4 (1), 5.8 (4), 5.10 (2), 6.3 (1)
src/core/rust-engine/store-members/timeline-repair-reads.ts	5.1d (2), 5.1e (1), 5.1f (2), 7.5 (5)
src/core/rust-engine/store-members/topology-store.ts	5.1a (3)
src/core/rust-engine/store-members/transactions.ts	5.1a (10), 5.1h (9)
src/core/rust-engine/store-members/trust-fence.ts	5.1e (1), 5.1f (2), 5.1g (1), 5.8 (1), 7.2 (3)
src/core/rust-engine/store-members/trust-proposals.ts	5.4 (2), 5.10 (2), 8.5 (6)
src/core/rust-engine/store-members/trust-tier-reads.ts	5.4 (5), 5.8 (1), 6.5 (1), 8.5 (23)
src/core/rust-engine/store-members/trust-withdrawals.ts	5.1a (2), 5.1d (2), 5.1h (1), 5.3 (1), 6.7 (1), 7.2 (2), 7.3 (1), 8.4 (1), 8.5 (3)
src/core/rust-engine/store-members/trust-write-gate.ts	6.7 (11), 8.5 (16)
src/core/rust-engine/store-members/twin-merge.ts	6.7 (6)
src/core/rust-engine/store-members/versions.ts	5.1a (4), 5.10 (1), 6.7 (4), 7.2 (1), 7.3 (2), 7.5 (3), 8.1 (4)
src/core/rust-engine/store-members/visibility-scans.ts	5.8 (17)
src/core/rust-engine/store-members/volunteer-events.ts	6.3 (3)
src/core/rust-engine/store-members/withdrawal-commit.ts	6.7 (4), 8.5 (7)
src/core/rust-engine/store-members/withdrawal-pages.ts	8.5 (3)
src/core/rust-engine/store-members/write-attribution.ts	5.4 (6)
src/core/rust-engine/store-members/write-guards.ts	5.1a (2), 5.1f (1), 5.1g (1), 5.6 (14)
src/core/rust-engine/store-members/write-misc.ts	5.1a (3), 5.1g (6), 5.1h (3), 5.6 (29)
src/core/rust-engine/store-members/writer-status.ts	5.1f (1), 5.1g (2), 5.6 (3)
src/core/schema-migrations/latest.generated.ts	5.1a (1)
src/core/schema-migrations/registry.generated.ts	5.1a (5)
src/shadow/adapter-digests.generated.ts	5.1h (192), 5.1i (86)
test/agent-register.test.ts	5.1g (1), 5.1i (1)
test/append-page-operation-lists.test.ts	5.1i (2)
test/archived-source-scoping.test.ts	5.1i (3)
test/auth-list-member-status-gbra593.test.ts	5.1g (1)
test/backup-restore-sql-steps.test.ts	5.1i (6)
test/canonical-writer-inventory.test.ts	5.1i (3)
test/collate-agent-session-takes.test.ts	5.1i (4)
test/collate-body-tiling.test.ts	5.1i (1)
test/collate-core-memory.test.ts	6.8 (1)
test/collate-facts-pages.test.ts	5.1i (1)
test/collate-forecast-journal.test.ts	5.1i (2)
test/collate-git-holds.test.ts	5.1i (1)
test/collate-marker-repair.test.ts	5.1i (3)
test/collate-repair-propose.test.ts	5.1i (14)
test/doctor-rust-owner-client.serial.test.ts	5.1i (29)
test/doctor.test.ts	5.1i (7), 6.8 (2)
test/e2e/auth-permissions.test.ts	5.1g (1)
test/e2e/persistence-writer-admin-lock.test.ts	5.1e (1)
test/engine-open.serial.test.ts	5.1i (59)
test/engine-parity/access-policy.test.ts	6.4 (22), 7.2 (1)
test/engine-parity/alias-fanout-reads.test.ts	8.4 (7)
test/engine-parity/backlinks-hidden-target.test.ts	7.4 (3)
test/engine-parity/chunks.test.ts	9.3 (6)
test/engine-parity/cli-reads-export.test.ts	5.1i (4), 5.3 (9)
test/engine-parity/code-eval-salience.test.ts	6.4 (4), 6.8 (1)
test/engine-parity/collate-aggregated-lists.test.ts	5.1i (12), 8.4 (1)
test/engine-parity/collate-belief-cycle-walks.test.ts	8.5 (13), 8.6 (1)
test/engine-parity/collate-command-listings.test.ts	9.4 (20)
test/engine-parity/collate-core-page-lists.test.ts	9.4 (41)
test/engine-parity/collate-doctor-access.test.ts	5.1i (23), 8.1 (13)
test/engine-parity/collate-doctor-persistence.test.ts	9.3 (50)
test/engine-parity/collate-doctor.test.ts	8.2 (21)
test/engine-parity/collate-engine-sql.test.ts	5.1i (68), 5.3 (1), 5.6 (1), 5.7 (1), 6.1 (5), 6.7 (1), 7.1 (2), 7.4 (1), 8.1 (4)
test/engine-parity/collate-facts-home.test.ts	7.4 (3)
test/engine-parity/collate-ontology-config.test.ts	5.1i (12)
test/engine-parity/collate-outputs.test.ts	7.4 (15)
test/engine-parity/collate-persistence-a.test.ts	8.4 (72), 8.7 (1)
test/engine-parity/collate-persistence-b.test.ts	5.1i (38), 9.3 (50)
test/engine-parity/collate-referrer-ties.test.ts	5.1i (14), 6.2 (3)
test/engine-parity/collate-repair-scans.test.ts	5.1i (11), 5.2 (1), 7.5 (3)
test/engine-parity/collate-schema-pack-samples.test.ts	5.1i (14)
test/engine-parity/collate-slug-sources.test.ts	5.1i (12), 9.4 (9)
test/engine-parity/collate-store-listings.test.ts	9.4 (51)
test/engine-parity/collate-ties.test.ts	5.1i (17), 6.1 (1)
test/engine-parity/config-ingest.test.ts	5.1i (2)
test/engine-parity/coverage.ts	5.1a (198), 5.1d (26), 5.1e (58), 5.1f (83), 5.1g (139), 5.1h (141), 5.1i (25), 5.2 (36), 5.3 (60), 5.4 (33), 5.5 (2), 5.6 (44), 5.7 (55), 5.8 (75), 5.9 (16), 5.10 (165), 6.1 (102), 6.2 (9), 6.3 (80), 6.4 (18), 6.5 (10), 6.6 (3), 6.7 (122), 6.8 (164), 7.1 (84), 7.2 (52), 7.3 (19), 7.4 (56), 7.5 (30), 7.6 (5), 8.1 (29), 8.2 (29), 8.3 (39), 8.4 (1), 8.5 (64), 8.6 (27), 8.7 (12)
test/engine-parity/cycle-locks.test.ts	5.1i (1), 6.3 (1)
test/engine-parity/duplicate-import.test.ts	6.7 (4)
test/engine-parity/extraction.test.ts	5.1i (1), 8.1 (1)
test/engine-parity/fact-purge-commit.test.ts	7.3 (11), 8.7 (1)
test/engine-parity/family-tail-sites.test.ts	5.1i (17), 5.10 (8), 8.2 (1), 8.5 (12)
test/engine-parity/field-usage.test.ts	5.1i (2)
test/engine-parity/harness.ts	5.1a (3), 5.1i (50), 5.8 (1), 6.7 (1), 8.1 (2)
test/engine-parity/hidden-exact-identity.test.ts	5.1i (5)
test/engine-parity/hot-memory-meta.test.ts	8.2 (11), 9.4 (2)
test/engine-parity/import-command.test.ts	5.1i (2)
test/engine-parity/import-path.test.ts	9.3 (1)
test/engine-parity/import-writes.test.ts	5.1i (6)
test/engine-parity/links.test.ts	6.1 (37)
test/engine-parity/open-loops.test.ts	5.1i (3)
test/engine-parity/owner-only-row-delete-marks.test.ts	5.1i (16)
test/engine-parity/pages.test.ts	5.3 (47), 5.7 (3)
test/engine-parity/private-page-reads.test.ts	8.6 (58)
test/engine-parity/reads-privacy.test.ts	8.4 (3)
test/engine-parity/refusal-swallow-sites.test.ts	8.2 (14), 9.4 (4)
test/engine-parity/rust-arm.ts	5.1i (15), 6.7 (1)
test/engine-parity/rust-tally.ts	5.1i (24)
test/engine-parity/search-privacy.test.ts	8.2 (17)
test/engine-parity/search-private-fence.test.ts	8.2 (3)
test/engine-parity/search-reads.test.ts	7.4 (6)
test/engine-parity/search.test.ts	8.2 (7)
test/engine-parity/segmented-callers.test.ts	9.3 (15)
test/engine-parity/segmented-rewrite.test.ts	7.2 (15)
test/engine-parity/stats-vectors.test.ts	5.1i (1)
test/engine-parity/stats.test.ts	5.1i (4), 6.8 (1)
test/engine-parity/sync-aliases.test.ts	5.1i (3)
test/engine-parity/takes.test.ts	5.1c (4), 5.1i (1), 5.8 (2), 6.7 (2), 7.5 (1), 8.1 (1), 8.3 (1), 8.6 (4)
test/engine-parity/timeline-reads.test.ts	5.1i (1)
test/engine-parity/timeline.test.ts	7.4 (72)
test/engine-parity/traversal-cache.test.ts	8.3 (10)
test/engine-parity/trust-tier-reads.test.ts	8.5 (45)
test/engine-parity/versions-raw.test.ts	8.1 (14)
test/engine-parity/wanted-links.test.ts	5.1i (5)
test/engine-parity/withdrawal-discovery-reads.test.ts	5.1i (6)
test/engine-parity/write-attribution.test.ts	5.1i (28), 5.4 (13)
test/engine-sql-caller-raw-sql-pins.test.ts	5.1i (163), 5.6 (2), 5.8 (3), 5.9 (11), 6.2 (493), 6.3 (19), 6.4 (24), 6.5 (4), 6.7 (39), 6.8 (4), 7.1 (4), 8.1 (3), 8.2 (7), 8.3 (15), 8.5 (9), 8.6 (2), 8.7 (1)
test/engine-sql-dynamic-pins-a.test.ts	5.1i (45), 6.7 (5), 7.5 (2)
test/engine-sql-dynamic-pins-b.test.ts	5.1i (44), 5.9 (2), 6.7 (36)
test/engine-surface-coverage.test.ts	5.1a (189), 5.1c (2), 5.1d (28), 5.1e (51), 5.1f (82), 5.1g (132), 5.1h (122), 5.2 (36), 5.3 (59), 5.4 (31), 5.5 (2), 5.6 (44), 5.7 (55), 5.8 (75), 5.9 (16), 5.10 (165), 6.1 (102), 6.2 (9), 6.3 (80), 6.4 (18), 6.5 (10), 6.6 (3), 6.7 (122), 6.8 (164), 7.1 (84), 7.2 (52), 7.3 (19), 7.4 (56), 7.5 (30), 7.6 (5), 8.1 (29), 8.2 (29), 8.3 (39), 8.4 (1), 8.5 (64), 8.6 (27), 8.7 (12)
test/engine-swap-cli.test.ts	5.1c (1), 5.1i (13), 9.1 (14)
test/eval-contradictions/no-valid-until-write.test.ts	5.1a (1), 5.1i (9)
test/family-tail-sites-sql-pin.test.ts	5.1i (51), 5.6 (4), 5.7 (2), 7.4 (2), 8.2 (1), 8.5 (25)
test/fix-wave-structural.test.ts	5.1i (1)
test/guard-ledgers-fail-closed-7632.test.ts	5.1a (3)
test/held-embedding-approval.serial.test.ts	5.1i (40)
test/helpers/config-reader-registry.ts	5.1a (2), 5.1i (8)
test/helpers/list-reads-caller-sql.ts	5.1i (179)
test/helpers/postgres-engine-sql-cases.ts	5.1a (263), 5.1d (39), 5.1e (66), 5.1f (106), 5.1g (170), 5.1h (171), 5.1i (86), 5.2 (47), 5.3 (65), 5.4 (36), 5.5 (3), 5.6 (57), 5.7 (79), 5.8 (93), 5.9 (16), 5.10 (199), 6.1 (147), 6.2 (17), 6.3 (82), 6.4 (37), 6.5 (11), 6.6 (6), 6.7 (132), 6.8 (166), 7.1 (88), 7.2 (59), 7.3 (21), 7.4 (61), 7.5 (30), 7.6 (5), 8.1 (46), 8.2 (29), 8.3 (46), 8.4 (1), 8.5 (65), 8.6 (30), 8.7 (12)
test/ns-read-move-parity.test.ts	5.1i (3), 6.7 (1)
test/openclaw-compact-node-loadable.test.ts	5.1i (3)
test/page-row-deleters-guard-6712.test.ts	5.1a (3), 5.1i (6)
test/persistence-true-up-sites.test.ts	5.1a (2), 5.1i (5)
test/pregate-allowlist-cache-keys.test.ts	5.1i (12)
test/purge-scrub-followups-9068.test.ts	5.1e (1)
test/receipt-coverage.test.ts	5.1i (2)
test/rust-arm-harness.test.ts	5.1i (51)
test/rust-owner-forwarded-writes.test.ts	5.1i (16), 5.4 (62)
test/rust-owner-ipc-confirming-reads.test.ts	7.1 (1), 9.4 (5)
test/rust-parity-tally.test.ts	5.1i (12)
test/rust-raw-sql-inventory.test.ts	5.1i (68)
test/scripts/capability-refusal-rule.test.ts	5.1i (2)
test/scripts/rust-cli-parity-workflow.test.ts	5.1i (28)
test/scripts/rust-engine-addon-shards-workflow.test.ts	PR-B (5), 5.1i (87)
test/shadow-adapter-identity.test.ts	5.1i (2)
test/shared-skills-catalog.test.ts	8.7 (1)
test/st-write-move-parity.test.ts	5.1i (1)
test/sync-holds-store.test.ts	5.1a (1)
test/token-mint.test.ts	5.1g (2)
test/trust-write-gate-drift.test.ts	5.1i (25)
test/wakeshift-pr2.serial.test.ts	5.1g (4), 5.1i (1)
test/write-attribution-legacy.test.ts	5.1c (1)
```

Split test files: each test file above that lists more than one PR is split by case; each case lands with the latest PR whose members it needs. `test/helpers/config-reader-registry.ts` is a hub file split by unit (entry).
Hub files that are not TypeScript (rust-engine.yml, docs/TESTING.md, llms-full.txt, package.json, scripts/rust-engine-pool-weights.tsv, scripts/serial-files.tsv, scripts/structural-suites.tsv): each PR adds only its own lines (its lanes, weights, scripts and .serial rows) and regenerates the generated files (`bun run build:llms`, the structural-suites and flag-registry generators). The cut tool keeps master's copy of these; the PR adds its lines by hand.
Trunk-only (stay on rust-engine/main, in no master PR): scripts/trunk/* and test/scripts/trunk-addon-job-census.test.ts.


## 8. Landing model, dates and the fresh-init path

Model: the dates are section 0's merged-PR dates (cutter/sim3.py on the merged prdeps, proof/cap15k/sim3-size-{best,mid,worst}.tsv; section 0 gives the arguments). A cut lands with its merged PR. C1-proof depends on 9.4: the section 11 census shows its Rust arm passes only on the full chain, not on 5.1i.

| last PR of | best | middle | worst |
|---|---|---|---|
| PR-8 | Mon Dec 7 15:00 PST | Tue Dec 8 17:00 PST | Fri Dec 11 12:00 PST |
| 5 | Thu Dec 10 15:00 PST | Fri Dec 11 17:00 PST | Tue Dec 15 12:00 PST |
| 6 | Thu Dec 10 17:00 PST | Fri Dec 11 20:00 PST | Tue Dec 15 15:00 PST |
| 7 | Thu Dec 10 20:00 PST | Sat Dec 12 08:00 PST | Tue Dec 15 18:00 PST |
| vector search tie fix (11087) | landed Sat Dec 5 12:51 PM PST | landed | landed |
| page purge memory fix (11109) | landed Sun Dec 6 3:39 AM PST | landed | landed |
| 8 | Fri Dec 11 08:00 PST | Sat Dec 12 10:00 PST | Wed Dec 16 08:00 PST |
| 9 | Fri Dec 11 10:00 PST | Sat Dec 12 13:00 PST | Wed Dec 16 12:00 PST |
| C1-proof | Fri Dec 11 13:00 PST | Sat Dec 12 15:00 PST | Wed Dec 16 15:00 PST |

Chain depth 34 levels; 47 PRs in this table (part PRs 43), plus 11064, PS and the two landed memory fixes (11087, 11109). Largest part PR: 5.1a at 14199 A1.

### Fresh-init path (the config.ts -> env-trust.ts closure)

The fresh-init path is every PR that holds a file the fresh-init trace named (16 caller files, the 7 members it reads, the 16 members of the second trace (ruling off15-fwd), shared-skills setup and migration, env-trust.ts) plus all their depends-on PRs. Its static closure is 1677 nodes, 30111 A1. This manifest pins that whole closure into part 5.1 (rows `pin ... fresh-init closure` in overrides.tsv), so the path is 10 PRs: PR-B 5.1a 5.1b 5.1c 5.1d 5.1e 5.1f 5.1g 5.1h 5.1i. C1-proof itself depends on 9.4 (section 0).
Runtime check of the path: the C1 proof test (test/rust-fresh-init-e2e.serial.test.ts, Rust arm with the addon required) ran on the cuts 5.1g, 5.1h, 5.1i, C1-proof. The first cut where it passes: C1-proof.


## 9. Earlier gap report (retired)

The gap report kept in manifest 5ab084ec85 (its section 9) counted rust-engine/main 83708b45d0 against master 5c655c0417 and used the first capability cut. It is retired: section 1 gives the current refs and gap, and section 2 gives the current PRs. Read the old text with `git show 5ab084ec85:docs/handoff/parts-5-9-manifest.md`.

## 10. Cross-check with the part 6 member-edge list

Source: origin vorflux/part6-member-edges d465dc76cb, docs/handoff/member-edges-part6.tsv (232 rows: 137 source moves, 66 test moves, 29 test-no-pr). It is a cross-check, not the authority; the runtime proof on the cuts (section 11) is.

Result: agree 161, differ 33, split 38, absent 0. Agree = the file lands in (or, for a source file, before) the PR the list names. Split = a hub or split test file, cut by unit across the PRs shown. Differ: each row and its reason below. A source file that lands earlier than the list needs is an agree; a differ source file lands later than the list's `needs` PR because the list read the member from a test, and the member's declaration on master is unchanged (no typecheck edge) or a later PR is the first gap user.

| kind | file | per-file manifest | part 6 needs | new PR | reason |
|---|---|---|---|---|---|
| source | src/core/engine-sql/sources.ts | 6.5 | 5.1 | 5.1a,5.1d,5.1e,5.1f,5.1g,5.1h | cut by unit/case across 5.1a, 5.1d, 5.1e, 5.1f, 5.1g, 5.1h |
| source | src/core/engine-sql/persistence-claims.ts | 5.7 | 5.1 | 5.1a,5.1f,5.1g,5.1h | cut by unit/case across 5.1a, 5.1f, 5.1g, 5.1h |
| source | src/core/engine-sql/persistence-idle-probe.ts | 6.3 | 5.1 | 5.1a | cut by unit/case across 5.1a |
| source | src/core/engine-sql/write-misc.ts | 5.5 | 5.1 | 5.1a,5.1g,5.1h | cut by unit/case across 5.1a, 5.1g, 5.1h |
| source | src/core/engine-sql/question-reads.ts | 8.5 | 5.1 | 8.5 | differs: earliest user F:test/question-reads-sql-pin.test.ts in 8.5 (import listQuestionCandidatePages from src/core/engine-sql/question-reads.ts) |
| source | src/core/engine-sql/entity-reads.ts | 6.1 | 5.1 | 5.1d,5.1e,5.1f,5.1g,5.1h | cut by unit/case across 5.1d, 5.1e, 5.1f, 5.1g, 5.1h |
| source | src/core/engine-sql/doctor-tallies.ts | 6.8 | 5.1 | 5.2 | differs: earliest user B:countLiveSegmentedPages in 5.2 (import countLiveSegmentedPages from src/core/engine-sql/doctor-tallies.ts) |
| source | src/core/engine-sql/doctor-reads.ts | 6.8 | 5.1 | 5.2 | differs: earliest user B:listSchemaPackSourceOverrides in 5.2 (import SchemaPackSourceOverrideRow from src/core/engine-sql/doctor-reads.ts) |
| source | src/core/engine-sql/source-archive.ts | 8.4 | 5.1 | 5.1d,5.1h | cut by unit/case across 5.1d, 5.1h |
| source | src/core/engine-sql/code-edges.ts | 6.1 | 5.3 | 5.4 | differs: earliest user B:clearCodeEdgesLeavingChunks in 5.4 (import clearCodeEdgesLeavingChunks from src/core/engine-sql/code-edges.ts) |
| source | src/core/engine-sql/page-view-digests.ts | 5.6 | 5.5 | 5.6 | differs: earliest user B:readPageViewDigest in 5.6 (import PageViewDigestKey from src/core/engine-sql/page-view-digests.ts) |
| source | src/core/engine-sql/reflex-reads.ts | 5.6 | 5.1 | 5.6 | differs: earliest user F:src/core/rust-engine/store-members/reflex-reads.ts in 5.6 (import BriefEntityPageOpts from src/core/engine-sql/reflex-reads.ts) |
| source | src/core/engine-sql/admin-reads.ts | 5.6 | 5.5 | 5.6 | differs: earliest user B:readPagesForVersionHistory in 5.6 (import VersionPageRow from src/core/engine-sql/admin-reads.ts) |
| source | src/core/engine-sql/facts-cycle.ts | 7.1 | 5.5 | 5.1a,5.1e | cut by unit/case across 5.1a, 5.1e |
| source | src/core/engine-sql/synopsis-tier.ts | 5.8 | 5.5 | 5.6 | differs: earliest user F:src/core/rust-engine/store-members/synopsis-tier.ts in 5.6 (import SynopsisTierSources from src/core/engine-sql/synopsis-tier.ts) |
| source | src/core/engine-sql/slug-spelling-repair.ts | 6.8 | 5.5 | 5.6 | differs: earliest user B:readRowSecurityTables in 5.6 (import readRowSecurityTables from src/core/engine-sql/slug-spelling-repair.ts) |
| source | src/core/engine-sql/chronicle-ledger.ts | 5.10 | 5.8 | 5.10 | differs: earliest user B:upsertChronicleRow in 5.10 (import ChronicleRowUpsert from src/core/engine-sql/chronicle-ledger.ts) |
| source | src/core/engine-sql/calibration-profiles.ts | 8.3 | 5.8 | 5.10 | differs: earliest user B:isCalibrationProfileUnchanged in 5.10 (import CalibrationProfileUnchangedSpec from src/core/engine-sql/calibration-prof) |
| source | src/core/engine-sql/jobs-checks.ts | 6.3 | 5.8 | 5.10 | differs: earliest user B:countDeadDreamSubmissionRows in 5.10 (import DeadDreamSubmissionSpec from src/core/engine-sql/jobs-checks.ts) |
| source | src/core/engine-sql/jobs-subagent.ts | 6.3 | 5.8 | 5.10 | differs: earliest user B:summarizeSubagentToolExecutions in 5.10 (import summarizeSubagentToolExecutions from src/core/engine-sql/jobs-subagent.ts) |
| source | src/core/engine-sql/cycle-reads.ts | 5.10 | 5.8 | 5.10 | differs: earliest user B:readCycleListingInstant in 5.10 (import readCycleListingInstant from src/core/engine-sql/cycle-reads.ts) |
| source | src/core/engine-sql/files-ops.ts | 8.3 | 5.8 | 5.10 | differs: earliest user B:listFileRowsForVerify in 5.10 (import FileRecord from src/core/engine-sql/files-ops.ts) |
| source | src/core/engine-sql/derivation-trust.ts | 7.2 | 5.8 | 5.10 | differs: earliest user B:lowerTrustTier in 5.10 (import lowerTrustTier from src/core/engine-sql/derivation-trust.ts) |
| source | src/core/engine-sql/sweep-reads.ts | 5.9 | 5.7 | 5.9 | differs: earliest user B:listFactsFencePages in 6.1 (import FactsFencePagesQuery from src/core/engine-sql/sweep-reads.ts) |
| source | src/core/engine-sql/manual-links.ts | 6.2 | 5.7 | 6.1 | differs: earliest user F:src/core/rust-engine/store-members/manual-links.ts in 6.1 (import ManualLinkStore from src/core/engine-sql/manual-links.ts) |
| source | src/core/engine-sql/connector-db-cursor.ts | 8.3 | 6.7 | 8.3 | differs: earliest user F:src/core/connectors/db-cursor.ts in 8.3 (import CONNECTOR_DB_CURSOR_OP from src/core/engine-sql/connector-db-cursor.ts) |
| source | src/core/engine-sql/repair-fence-scans.ts | 7.5 | 6.8 | 7.5 | differs: earliest user B:listContactRowPages in 7.5 (import ContactRowQuery from src/core/engine-sql/repair-fence-scans.ts) |
| source | src/core/engine-sql/version-prune.ts | 8.1 | 7.1 | 7.2 | differs: earliest user B:pruneHoldingPageVersions in 7.2 (import pruneHoldingPageVersions from src/core/engine-sql/version-prune.ts) |
| source | src/core/engine-sql/lost-fence-reads.ts | 7.2 | 7.1 | 7.2 | differs: earliest user B:listRetiredFenceItems in 7.2 (import(./engine-sql/lost-fence-reads.ts).RetiredFenceItem) |
| source | src/core/engine-sql/repair-busy.ts | 7.5 | 6.8 | 7.4 | differs: earliest user B:readRepairBusyRows in 7.4 (import RepairBusyRows from src/core/engine-sql/repair-busy.ts) |
| source | src/core/engine-sql/fact-text-repair.ts | 7.2 | 6.8 | 7.2 | differs: earliest user B:listRedactedFactCandidates in 7.4 (import RedactedFactRow from src/core/engine-sql/fact-text-repair.ts) |
| source | src/core/engine-sql/label-repair-reads.ts | 7.2 | 6.8 | 7.2 | differs: earliest user B:listLabelFactCandidates in 7.4 (import LabelFactArgs from src/core/engine-sql/label-repair-reads.ts) |
| source | src/core/engine-sql/page-extraction-state.ts | 8.1 | 7.1 | 8.1 | differs: earliest user B:readPageExtractionWatermark in 8.1 (import PageExtractionPipeline from src/core/engine-sql/page-extraction-state.ts) |
| source | src/core/engine-sql/repair-page-reads.ts | 6.7 | 5.1 | 6.7 | differs: earliest user F:src/core/persistence/origin-index.ts in 6.7 (import ORIGIN_INDEX_NAME from src/core/engine-sql/repair-page-reads.ts) |
| source | src/core/engine-sql/overwrite-reads.ts | 5.3 | 5.1 | 5.3 | differs: earliest user F:src/core/persistence/overwritten-edits.ts in 6.7 (import OverwriteContentRow from src/core/engine-sql/overwrite-reads.ts) |
| test-no-pr | test/scripts/rust-engine-addon-shards-workflow.test.ts | PR-B | NONE (split by case; each case lands with the latest PR whose members it needs) | PR-B,5.1i | cut by unit/case across PR-B, 5.1i |
| test | test/doctor.test.ts | PR-8 | 8.1 | 5.1i,6.8 | cut by unit/case across 5.1i, 6.8 |
| test-no-pr | test/append-page-operation-lists.test.ts | 5.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/canonical-writer-inventory.test.ts | 5.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/page-row-deleters-guard-6712.test.ts | 5.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1a,5.1i | cut by unit/case across 5.1a, 5.1i |
| test-no-pr | test/pregate-allowlist-cache-keys.test.ts | 5.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/st-write-move-parity.test.ts | 5.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/engine-parity/segmented-callers.test.ts | 5.6 | NONE (split by case; each case lands with the latest PR whose members it needs) | 9.3 | cut by unit/case across 9.3 |
| test-no-pr | test/engine-parity/segmented-rewrite.test.ts | 5.6 | NONE (split by case; each case lands with the latest PR whose members it needs) | 7.2 | cut by unit/case across 7.2 |
| test-no-pr | test/engine-parity/write-attribution.test.ts | 5.6 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i,5.4 | cut by unit/case across 5.1i, 5.4 |
| test-no-pr | test/write-attribution-legacy.test.ts | 5.6 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1c | cut by unit/case across 5.1c |
| test-no-pr | test/backup-restore-sql-steps.test.ts | 5.7 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test | test/engine-parity/backlinks-hidden-target.test.ts | 5.7 | 6.1 | 7.4 | cut by unit/case across 7.4 |
| test | test/helpers/owner-identity-members.ts | 5.9 | 5.10 | 5.8 | differs: latest need B:listGoogleSourceMembers in 5.8 (member listGoogleSourceMembers (named in a string)) |
| test | test/persistence-request-indexes.test.ts | 6.5 | 9.2 | 5.1c | differs: latest need F:src/core/persistence/schema.ts in 5.1a (import PERSISTENCE_SCHEMA_STATEMENTS from src/core/persistence/schema.ts) |
| test | test/persistence-sync-holds.test.ts | 6.5 | 6.7 | 5.1c | differs: latest need F:test/helpers/persistence-postgres.ts in 5.1i (import isolatedPersistencePostgres from test/helpers/persistence-postgres.ts) |
| test-no-pr | test/persistence-true-up-sites.test.ts | 6.5 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1a,5.1i | cut by unit/case across 5.1a, 5.1i |
| test-no-pr | test/shadow-adapter-identity.test.ts | 6.7 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/helpers/config-reader-registry.ts | 6.8 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1a,5.1i | cut by unit/case across 5.1a, 5.1i |
| test-no-pr | test/trust-write-gate-drift.test.ts | 7.1 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/archived-source-scoping.test.ts | 8.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/eval-contradictions/no-valid-until-write.test.ts | 8.5 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1a,5.1i | cut by unit/case across 5.1a, 5.1i |
| test-no-pr | test/receipt-coverage.test.ts | 8.5 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test | test/helpers/shadow-off-cost.ts | 9.1 | 9.3 | 8.7 | differs: latest need B:listSharedSkillFollowSources in 8.7 (member listSharedSkillFollowSources (named in a string)) |
| test | test/helpers/shadow-seed-fixture.ts | 9.1 | 9.3 | 6.7 | differs: latest need B:addTrustAllowRule in 6.7 (member addTrustAllowRule) |
| test-no-pr | test/scripts/capability-refusal-rule.test.ts | 9.1 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/engine-swap-cli.test.ts | 9.2 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1c,5.1i,9.1 | cut by unit/case across 5.1c, 5.1i, 9.1 |
| test-no-pr | test/doctor-rust-owner-client.serial.test.ts | 9.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/openclaw-compact-node-loadable.test.ts | 9.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/rust-owner-forwarded-writes.test.ts | 9.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i,5.4 | cut by unit/case across 5.1i, 5.4 |
| test-no-pr | test/rust-owner-ipc-confirming-reads.test.ts | 9.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 7.1,9.4 | cut by unit/case across 7.1, 9.4 |
| test-no-pr | test/scripts/rust-cli-parity-workflow.test.ts | 9.3 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/fix-wave-structural.test.ts | 9.4 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/rust-parity-tally.test.ts | 9.4 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/rust-raw-sql-inventory.test.ts | 9.4 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |
| test-no-pr | test/engine-open.serial.test.ts | 9.4 | NONE (split by case; each case lands with the latest PR whose members it needs) | 5.1i | cut by unit/case across 5.1i |


## 11. Runtime proof of every cut

Run: `cutter/proofrun.sh` (three lanes; round directory p16). Per id in chain order: `bun docs/handoff/parts-cutter/cut.ts <id> --out <dir>`, then in that dir:
- tsc: `node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit` (count of `error TS`).
- check: `cargo check -p gbrain-store -p gbrain-napi --all-targets` in rust/ (exit code; `cached` = the same rust/ tree already passed).
- build: `cargo build --release -p gbrain-napi` (the addon the next columns load; `cached` as above).
- init-pglite, init-rust: `gbrain init --pglite|--rust --no-embedding --non-interactive --json` in a new empty home. Cell = exit code / memory check passed (1 = yes); `tdz` counts "before initialization" errors.
- parity: the PR's own test/engine-parity/*.test.ts files with the Rust arm on and the addon required (exit code, pass/fail counts); `none` = the PR changes no parity file.
- proof: the C1 proof test, on the last cuts of the fresh-init path and on C1-proof (exit code, pass/fail counts). It must pass on the last path cut and on C1-proof; on the cuts before them it only shows where the Rust arm starts to pass.

| id | tsc | check | build | init-pglite | init-rust | parity | proof | green |
|---|---:|---|---|---|---|---|---|---|
| PR-A | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| PR-B | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| PR-8 | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| 5.1a | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| 5.1b | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| 5.1c | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| 5.1d | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| 5.1e | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| 5.1f | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | - | no |
| 5.1g | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | 1(4pass/2fail) | no |
| 5.1h | 0 | cached | cached | 0/1/tdz0 | 2/0/tdz0 | none | 1(4pass/2fail) | no |
| 5.1i | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(180pass/0fail) | 1(4pass/2fail) | no |
| 5.2 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(1pass/0fail) | - | yes |
| 5.3 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(121pass/0fail) | - | yes |
| 5.4 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(11pass/0fail) | - | yes |
| 5.5 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | none | - | yes |
| 5.6 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(65pass/0fail) | - | yes |
| 5.7 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(96pass/0fail) | - | yes |
| 5.8 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(102pass/0fail) | - | yes |
| 5.9 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | none | - | yes |
| 5.10 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(55pass/0fail) | - | yes |
| 6.1 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(92pass/0fail) | - | yes |
| 6.2 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(41pass/0fail) | - | yes |
| 6.3 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(28pass/0fail) | - | yes |
| 6.4 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(153pass/0fail) | - | yes |
| 6.5 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(6pass/0fail) | - | yes |
| 6.6 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | none | - | yes |
| 6.7 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(131pass/0fail) | - | yes |
| 6.8 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(76pass/0fail) | - | yes |
| 7.1 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(146pass/0fail) | - | yes |
| 7.2 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(81pass/0fail) | - | yes |
| 7.3 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(105pass/0fail) | - | yes |
| 7.4 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(191pass/0fail) | - | yes |
| 7.5 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(79pass/0fail) | - | yes |
| 7.6 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(3pass/0fail) | - | yes |
| 8.1 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(166pass/0fail) | - | yes |
| 8.2 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(249pass/0fail) | - | yes |
| 8.3 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(225pass/0fail) | - | yes |
| 8.4 | not run | | | | | | | no |
| 8.5 | not run | | | | | | | no |
| 8.6 | not run | | | | | | | no |
| 8.7 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(444pass/0fail) | - | yes |
| 9.1 | not run | | | | | | | no |
| 9.2 | not run | | | | | | | no |
| 9.3 | not run | | | | | | | no |
| 9.4 | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | 0(345pass/0fail) | - | yes |
| C1-proof | 0 | cached | cached | 0/1/tdz0 | 0/1/tdz0 | none | 0(6pass/0fail) | yes |

5.1e tsc: re-run on the tf18 cut, finished 9:06 PM PST Sat Dec 5 (`node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit`, 218 s): 0 errors. The 74 in earlier publishes was a stale row from round p9 (plan tf17), before the 5.1e/5.1f re-proof.

Steps to add for all 12 merged PRs by Mon Dec 7 10:00 AM PST (COORD-part6-gaps and COORD-p5-branchwide:2145-PST): (a) non-parity: each PR's own non-parity test files on its end cut; (b) unit: the full unit suite on each end cut, by file, DATABASE_URL unset. Step (b) would have caught the 2 tests that fail at 5.1c and pass at 9.4: test/rust-engine-member-access.test.ts and test/abort-cleanup-writes.test.ts.

Status of steps (a) and (b), round p15 (NOT DONE at this publish). A by-file driver started 5:43 AM PST Sun Dec 6 on 5.1c (cut before the p15c moves). It ran 3,595 of 6,490 files in 2 h 50 min, too slow for 12 cuts, and was stopped at 8:33 AM PST. Its 5.1c rows are kept as a cross-check only. Replacement, started 8:33 AM PST Sun Dec 6 on plan p15c: the full PGLite unit suite through the tree's own CI shard script (`scripts/test-shard.sh <i> 64`, DATABASE_URL unset), then each failing file alone on the cut, with G's copy of the file on the cut, on G and on master e5bdba554e. End cuts in order: 6.8, 5.10, 5.1c, 5.1f, 5.3, 7.6, 8.7, 9.4. Step (a) is the subset of each PR's own non-parity files. Results, re-placements and the per-file verdicts come with the Mon Dec 7 READY, together with the coordinator's full-unit asks (COORD-cutter-p6-fullunit:0840-PST).

Round p15 re-proof (plan p15c, targeted, not the full section 11 run). Every cut was cut with every copied file matching its source blob. Run 5:38 AM-8:35 AM PST Sun Dec 6; the cuts cut before the p15c moves were cut again on p15c. Results:

- tsc --noEmit: 0 errors on all 46 cuts 5.1a-9.4, PR-A, PR-B and PR-8 (C1-proof not re-run on p15). The first p15c tree of 5.1e had 2 errors (TS2339 in test/helpers/postgres-engine-sql-cases.ts:623-624, the OOS entry accessGrants landing after the DOMAIN_OF rows that name it); with that entry moved to 5.1e (section 0, round p15), 5.1e has 0.
- Member tables, all 43 cuts 5.1a-9.4: rust-engine-member-access 4/0; rust-owner-ipc-confirming-reads passes; engine-surface-coverage 10/1 before 9.4 (the UNCALLED case only) and 11/0 at 9.4; rust-owner-ipc-read-classes 7/0 at 9.3 and 9.4 (absent before 9.3).
- Privacy (test/engine-parity/belief-purge-privacy.test.ts, 3 arms): 3/0 on 5.1a, 5.1b, 5.1c, 5.1f, 5.3, 5.10, 6.8, 7.6, 8.7 and 9.4. The Rust arm stops on a typed `raw_sql` refusal on every one of these cuts up to 7.6 and is equal to PGLite at 8.7 and 9.4.
- Known, named failures (not cut-caused by p15): rust-engine-private-reads 51/20 at 5.1a-5.1c (named addition 4fb868192f with child.ts:246 makes it 71/0); on the Rust arm, delete-page, page-fence-writes, page-purge-reads, page-purge and repair-fence-kinds at 7.6 and 8.4, and takes-prepare and credential-grant-writes at 6.5-6.8, each fail one case only: "has no row in test/engine-parity/rust-tally.tsv". These are the per-PR tally rows that `parts-cutter/generator/guards.ts --only-tally` writes (open list: guard-rows.todo).
- Other targeted files, all passing on their cuts: backup-rust-roundtrip (PR-A, 5.4, 5.10, 6.8, 7.6, 8.5, 8.6), raw-sql-skip (5.8, 6.6, 6.7, 7.6, 8.7, 9.3, 9.4), doctor-typed-reads-stall (7.1-7.6), the 5 part 7 purge and compaction files at 8.5 and 8.6 (absent at 7.2-7.6, as planned), single-consumer-second-process (8.6), abort-cleanup-writes, facts-relink and bw6-savepoint-scope (5.1a-5.1c).

Round p16 status (NOT DONE at this publish): the full unit suite on cut 5.1c runs on three runners, one arm each (PGLite, Rust, Postgres), with the driver on vorflux/fullunit-driver (fullunit/README.md, "Plan p16 runner sheet"). The full-unit verdicts of plan p15 cut 5.10 (198 failing files, classed) are in parts-cutter/proof/fullunit-5.10-classes.tsv once committed with the second-lane brief.

Green: 29 of 47.


## 12. The cut tool

Every part session cuts its PRs with this tool; do not build your own cutter. Files: docs/handoff/parts-cutter/cut.ts (the tool), units.ts (the hub unit cutter it imports), cut-plan.json (this manifest's placement: file -> PR, hub unit -> PR).

```
# from a gbrain checkout that has master and rust-engine/main fetched, with node_modules (typescript) installed
bun docs/handoff/parts-cutter/cut.ts 5.1a --list            # the paths 5.1a changes against the PR before it (ids in chain order: section 2)
bun docs/handoff/parts-cutter/cut.ts 5.1a --out ../cut-5.1a  # a detached worktree at master with the 5.1a tree written into it
cd ../cut-5.1a && bun run typecheck                          # the first check of section 11 (then cargo check, init on both engines, its parity tests)
git switch -c vorflux/part5-5.1a && git add -A && git commit  # the session commits; the tool never commits or pushes
```

What `cut <id>` does: checks that master and rust-engine/main are the commits in section 1 and that their merge gives the gap tree; writes every gap file of PRs up to and including <id> (added, changed, deleted, renamed); for a hub file writes master's text plus the units of those PRs (imports trimmed to the names used); leaves every other file at master. `--plan <file>` uses another cut-plan.json. The plan pins the trees: when master moves, merge master into the branch after the cut (the tool cuts from the pinned master).


## 13. Named choices

- atom-backlog: src/core/engine-sql/atom-backlog.ts lands in 6.8 (its first gap user, the doctor extract-atoms check). PR-8 stays a small level-0 master PR (58 A1); 6.8 depends on PR-8 through the chain (5.1h needs PR-8). This is the simpler choice in the coordinator's p6-edges-list message.
- src/core/rust-engine.ts: a hub file cut by unit. Its top-level imports (RUST_ENGINE_MEMBERS, STORE_MEMBERS, OWNER_FORWARDED_OPERATIONS from owner-ipc/whole-op.ts, RECEIPT_STOP_OWNERS, rustStoreGuard) follow the units that use them: an imported module lands no later than the first PR that adds a unit using it, and the cut tool trims the import list to the names the kept units use. PRs that add its units: 5.1a, 5.1h, 5.1i, 5.2, 8.2, 9.3.
- Changed master signatures: an edge goes from any hub unit that uses a changed type or function to the module that defines it (for example getConfigValues -> lockConfigValues in engine-sql/config.ts; SourceSyncStampOptions in engine-sql/sources.ts). Typecheck on each cut checks it.
- Members served inside a PR: a store-member file (for example store-members/schema-detect.ts, serving pageTypeTotals, countLivePagesAtPathPrefix and probeUntypedPathPrefix) lands in the same PR as, or a later PR than, the bundle that declares each member it serves.
- Test helpers (test files that are not *.test.ts, such as test/engine-parity/harness.ts units and rust-refusals.ts) land as early as their own needs allow, so a test is never held late by a helper.
- Tests the part 6 list moved to a later PR for a runtime member (a parity case that calls a member through the Rust arm): pinned to that PR (rows `pin ... part 6 list` in overrides.tsv).
- Test files typecheck showed cannot be cut by case (a case uses a helper the other cases share): test/schema-error-write-paths.test.ts and test/doctor.test.ts. The first is a whole file; test/doctor.test.ts is a hub (PR-8 adds its doctor-search case).
- Compat edges (a gap change breaks a master caller) come from typecheck on the cuts. An attribution candidate that the broken file never names is dropped (cutter/prune.py), so one error does not glue unrelated files into one PR.
- C1-proof: test/rust-fresh-init-e2e.serial.test.ts stays its own PR (as in the earlier manifests), owned by the fresh-init session.
- PS (projection status through a typed member): as in the earlier manifests (new work, not in the gap). The vector search tie fix (https://github.com/garrytan/gbrain/pull/11087) and the page purge memory fix (https://github.com/garrytan/gbrain/pull/11109) have landed on master.
- Part 5 grows: 5.1 is 9 PRs (5.1a to 5.1i), a sequential chain: each needs the one before it. New ids are letters; the other ids keep their numbers.


## 14. Edges named by the port-tool pilot and the parts 8+9 session

Each edge below is in the graph (column 'edge'), lands in the PR shown, and the PR order holds it (the user PR is the same as or after the PR it needs, by the chain). The runtime proof in section 11 is the check.

| # | edge | user (PR) | needs (PR) | order holds |
|---|---|---|---|---|
| 1 | engine-members/facts-statements.ts entry listPurgeProbeItems -> engine-sql/facts-purge-plan.ts (PurgeItemsProbe) | 7.3 | 7.3 | yes |
| 1 | facts-statements.ts entry listPurgeVersionBodies -> engine-sql/segmented-purge-writes.ts (PurgeVersionBodyQuery, PurgeVersionBodyRow) | 5.1a | 5.1a | yes |
| 1 | facts-statements.ts projection-rebuild entries (listQueuedPageProjections and 20 more) -> engine-sql/projection-rebuild.ts | 5.1h | 5.1f | yes |
| 2 | engine-members/ledgers.ts entries registerPurgeRedaction, releasePurgeRedactionsForField, replayPagePurges, readPurgeReplaySchema -> engine-sql/belief-purge.ts | 7.3 | 5.1a | yes |

How 1 and 2 were fixed: the hub entries (members) that need those engine-sql files move with them (bundles), not whole PRs merged. facts-statements.ts and ledgers.ts are hub files cut by entry, so each entry lands with the engine-sql file it imports; the type-only import lines are trimmed to the names the kept entries use.

Parts 8+9 cycles (PR order, from prdeps.tsv; 'path' = the first PR depends on the second through the chain):

- 8.5 needs 8.2: yes.
- 8.5 needs 8.4: yes.
- 8.4 needs 8.5: no.
- 8.5 needs 8.1: yes.
- 8.1 needs 8.5: no.
- 8.6 needs 5.3: yes.

No PR depends on a later PR (placement reports 0 order violations), so no cycle remains between PRs. Item 5 of the pilot (v0_14_0.ts and v0_28_0.ts need rust-engine/errors.ts): v0_14_0.ts in 5.1i, v0_28_0.ts in 5.1i, rust-engine/errors.ts in 5.1a.


