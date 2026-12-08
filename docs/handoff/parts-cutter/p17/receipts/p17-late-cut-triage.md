# Late-cut failure triage: current p16.3 versus historical p14

## TL;DR

The exhaustive TSV contains **121 rows: every one of the 104 original 8.7 files and 17 original 9.4 files, once per cut**. It preserves original failing-file counts and all original cut/G-copy/G/master scores, including conflicting input counts. Every repair below is a **proposal**, not a verified fix. No repository file was edited and no commit, push, pull request, or external message was made.

We learned that the brief's “37 the same as G” describes **test text**, not 37 failures on G. Those 37 historical files pass on G and remain cut responsibilities. We also learned that p16.3 already supplies seven of the 55 historical G-test-copy repairs; avoid moving them again. The remaining **48** still have master test text at 8.7 and are bounded G-test-override candidates, not freshly validated repairs.

Focused current-plan testing covered **23 file/cut pairs** on isolated static materializations: **3 files passed, 20 failed**. At 8.7 the current selected versions of CLI flag validation (38/0), shadow retrieval map (3/0), and shadow follow producer (90/0) pass. At 9.4, coverage freshness/Postgres routing (4/2), missing ordinary Rust tally (7/1), and missing package check registration (17/1) remain concrete failures. Every failing focused file was confirmed once on identical snapshot text. No post-repair test was run.

The highest-leverage remaining work is to fix **masterOnly metadata and source/test pairings**, not product behavior: ordinary Rust tally is absent at every cut; Postgres-arm lists remain master and stale; package.json lacks an already-existing check; guard inventories name future source files; old source and new tests disagree on owner IPC, calibration, and swap planning. Some minimal dependency closures remain unresolved and are explicitly marked below.

## Evidence and interpretation

- Investigation HEAD: `99504087d280a3d48beed470edc3f96a319d6989`, branch `vorflux/p17-second-lane`; repository status clean at the final check.
- Historical 8.7 ref: `origin/vorflux/fullunit-8.7`, verified `e3bd5943cd1af91b8f42348458937d89398250a1`.
- Historical 9.4 ref: `origin/vorflux/fullunit-9.4`, verified `46423a0283a214f8feaee056e74e6bdfed4fb02c`.
- Original inputs at each ref: root `failing.recap-corrected.tsv` and `verdicts.recap-corrected.tsv`.
- Current plan: `docs/handoff/parts-cutter/cut-plan.json` and `overrides.tsv`; base master `e5bdba554e633c1412118a60ae6ca473e8baa35b`, merged G `b8820dcf10524cd0e27a5f38de3e4b07009617f4`.
- The historical runs used p14, not the current p16.3 plan. Historical G-copy results are useful placement evidence, not current passes. Historical scores are `exit_code/pass/fail`; “absent” is preserved.
- The merged object was initially absent locally. An early zero-output diff was invalid because Git reported a missing object; all such early observations were discarded. The exact pinned G object was fetched, then source comparisons were repeated successfully. Fetch changed only object storage/FETCH_HEAD.
- Override semantics matter: latest active non-null override wins through the cut immediately before a path's whole-file G landing. It also takes precedence over masterOnly/hub text. A late `files` placement does not mean the test is currently master if an earlier override is active.
- Read-only static snapshots were reconstructed with the official `units.ts` rebuild routine, populated with the base archive, and linked to installed dependencies. These are **not** official `cut.ts --out`/blob-check/count-check receipts. Other session workers' official cut directories were not used as this task's validation evidence.
- Commands were focused `bun test --timeout 30000 <one-file>` under an outer 100–150-second limit. No repository-wide Bun or Cargo suite ran. PGLite/mock/source-scanner checks do not establish real-addon, managed Rust, or Postgres-arm passes. Shadow write-compare had 60 explicit skips.
- `test/docs-repo-paths.test.ts` requires `git ls-files`. A separate diagnostic supplied a synthetic tracked-file list from present base/plan files through a narrow Git shim. Its 1/1 result is labeled diagnostic only; it is not official cut validation.
- The gstack install check failed because the instructed install script is absent; a read-only setup status check worked but did not establish workflow readiness. No gstack workflow is claimed. This was reported as infrastructure/instruction issues. Read-only work needs no new implementation approval.

### Historical class correction

| Cut | G-test-copy passes | G-test-copy still fails | Same-test-text, G passes | G-red | Solo cut passes |
|---|---:|---:|---:|---:|---:|
| 8.7 | 55 | 8 | 37 | 4 | 0 |
| 9.4 | 0 | 0 | 12 | 4 | 1 |

The four G-red rows recur at both cuts:

- `test/doctor-remote-parity.test.ts`: cut/G/master `1/1/1`.
- `test/owner-refusal.test.ts`: cut/G/master `1/4/1`.
- `test/engine-parity/coverage.test.ts`: cut `1/4/2`, G `1/5/1`, master `0/6/0`: **mixed**, not blanket baseline red.
- `test/scripts/rust-engine-addon-shards-workflow.test.ts`: cut `1/4/16`, G `1/19/1`, master absent: **15 additional cut failures**, plus one historical baseline failure.

Identical counts alone do not prove identical assertions or causes. The first two require matched fresh baseline reproductions before an exemption. No fresh G/master baseline run was made here. The skills-loop durability row at 9.4 passes alone on cut/G/master (4/0), so only historical shard/load evidence supports that row; no plan move is justified.

Two original-data inconsistencies must remain visible:

1. At 8.7, `test/rust-owner-ipc.test.ts` says 4 failing cases in failing TSV but 3 in verdict TSV and cut score `1/47/3`.
2. At 8.7, `test/shadow-follow.test.ts` says 1 failing case but cut score `1/105/2`; G has only 83 tests and G-copy 83 tests. Do not silently reconcile counts.

The 8.7 failing-file case counts sum to 302, whereas verdict case counts sum to 301. Neither is a fresh run count. The TSV preserves both original columns.

## P00: repairs already present; retain and validate, do not re-fix

Seven historical test-copy cases already have intentional current text placement:

| Test | Current repair |
|---|---|
| fix-wave-4-integration | Whole G test moved 9.4 -> 5.1c; separate known timing-flake note is not new passing evidence |
| fix-wave-4-journeys | Whole G test moved 9.4 -> 5.1c |
| owner-widening-census-gst3058 | Whole G test moved 9.4 -> 5.1c |
| persistence-request-indexes | Whole G test moved 9.2 -> 5.1c |
| postgres-engine-gauge-golden | Active G-test override from 5.6, despite file placement 9.4; acquires fixture delayed to 9.4 with generated overrides, G from 8.3 |
| scripts/sql-move-check | Active exact cut-specific override at 8.3 (same blob as 5.1g), despite file placement 9.4; it is intentionally not final G |
| shadow-follow-seal | Four real-store settings/SEEDED units at 5.1c; fakeReads/store stay 9.2; partial hub does not equal full G |

Current p16/p16.3 also repairs the bookkeeping exemption producer test, the every-write-family swap test, and member-by-member source write-map placement. These do not imply all tests in those files are fixed.

Generated repair coverage includes SQL golden texts (including fact-cache watermark), CLI golden/flag registry, export goldens, adapter digests, public-surface/error docs/CLI reference, structural-suites, regeneration contracts, and final llms-full text. The manifest records all-cut p16.3 count-check history, but explicitly says no full-unit p16.3 run was done. Historical export-surface passes alone at 8.7/9.4 do not satisfy fresh memory-capped p17 measurement.

Live generator checks in this task passed at **both cuts**: classify-tests, public-surface, flag registry, and adapter digests. These constituent passes are not standalone passes for every associated historical test. Retest affected generators after any additional moves.

## Exact remaining plan proposals

### P01: 48 late whole-test G-copy candidates

For each TSV row marked `PROPOSED_G_TEST_OVERRIDE`, add an **exact G blob override at 8.7**, keeping its existing 9.1/9.2/9.3/9.4 whole-file placement. This bounds the change to the owned late cuts and leaves earlier-cut ownership intact. It is a proposal supported by historical p14 G-copy success plus the current test still being master, not a claim that every current dependency is ready.

The TSV is the exhaustive file list and records each existing landing cut. `rust-owner-ipc-remote` additionally requires the owner dependency analysis P12 even though its historical G-copy passed. Derive earlier first-needed placement only with the first-cut owner; do not blanket move 48 files into 5.x.

### P02: autopilot typed transactions without the matching proxy fence

Queue `add()` and engine job transaction members land at 5.10, but `src/commands/autopilot.ts` stays master until 9.4. G's `guardAutopilotEngine` applies self-transacting engine members against the guarded proxy, not the raw target:

`Reflect.apply(value, SELF_TRANSACTING_MEMBERS.has(property) ? guarded : target, args)`.

Hubify and place `function:guardAutopilotEngine` plus `var:SELF_TRANSACTING_MEMBERS` at **5.10** (or supply the narrow exact override), retaining unrelated source at 9.4. The set names admitJob, completeJob, failJob, reclaimStalledJobs, cancelJobs, killTimedOutJobs, killWallClockJobs, retryJob. This is existing G code placement, not a new product patch. Coordinate earlier-cut ownership. Not live-tested here.

### P03: calibration requires source and test together

Live 8.7 is **20/3**, confirmed. The three MCP default-owner tests carry an old `executeRaw` mock. Trusted owner-holder resolution detects that method and calls ownerIdentity -> listMembers, whose G implementation at 5.1g calls the absent mock `readAccessMembers`. The G test's typed `getLatestCalibrationProfile` mock removes `executeRaw`, so owner-holder resolution does not enter that raw-capable branch. But that mock needs G `getLatestProfile`, while `src/commands/calibration.ts` stays master until 9.4. This explains why G-copy alone historically worsens failures.

Pair G test/source overrides at **8.7** through their 9.4 landing, or hub `function:getLatestProfile` and its corresponding existing mock/assertion units. Typed member/read-map availability suggests 8.3 as an earlier candidate, but it is not validated. Do not add fallback product behavior or just stub readAccessMembers: pair the already-existing intended implementations.

### P04: inventories must describe present source, not future source

Do not move failback implementation earlier just to satisfy inventories. `src/core/engine-swap/failback-copy.ts` is absent until 9.1.

- `docs/architecture/canonical-writers.tsv` G at 5.4: omit failback row through 8.7, introduce at **9.1**. Current canonical inventory test **4/1**, ENOENT.
- `test/page-row-deleters-guard-6712.test.ts`: move `var:REVIEWED / src/core/engine-swap/failback-copy.ts / #shell`, `/ count`, `/ why` **5.1i -> 9.1**. Current **1/1**.
- `test/trust-write-gate-drift.test.ts`: move `var:EXEMPT / src/core/engine-swap/failback-copy.ts` **5.1i -> 9.1**. Current **0/1**, ENOENT.
- `scripts/page-body-readers-baseline.tsv`: omit failback `writePage call:putPage` and `writePage field` rows until 9.1. Also retain the actual cut's reviewed raw readers in `src/cli/enforced-member.ts:427 storedPage` and `src/core/reindex-consent.ts:36 estimateReindexSpend` until their G typed rewrites at **9.3/9.4**. Current scanner has **4 violations at 8.7; zero at 9.4**. Use existing reviewed source/baseline evidence, not new permissive action codes.
- `docs/architecture/system-of-record.md` G at 5.4: its writer inventory must omit failback-copy's 5 writes until 9.1 and retain calibration/undo-wave's 1 direct write until its G rewrite at 9.4. Current write-attribution test **4/1**, exactly those two differences.

### P05: docs reference future files

Navigation test is **147/1**. The G `engines-2-purge.md` lands at 7.3, but its three links to `engines-2-shadow.md` target a new file absent until 9.1. Supply cut-specific purge doc text keeping a valid chain until the shadow page lands at **9.1**; do not silence the navigation test.

A separate synthetic Git-list diagnostic found **49 references to 33 absent targets across 12 key-files docs**. The generated appendix lists each exact document, target, and planned target landing. Override only future-reference text until those files land. Do not classify actual repository files as external allowlist entries. This diagnostic is not an official Git-backed failing test receipt.

### P06: doctor golden captures remain unverified

At both historical cuts these tests pass on G and master, so cut-specific fixture drift is still the supported hypothesis, not blanket environment red. Capture on the actual materialized cut and required engine, using its deterministic home/clock and TMPDIR=/tmp, then pin exact fixture overrides:

- content: `doctor/content-pglite-json`, `doctor/content-pglite-human`.
- hot checks: `doctor/hot-checks-pglite-json`, plus its Postgres counterpart when validating that arm.
- JSON: `doctor/json-pglite-fresh`, `doctor/json-pglite-fast`, `doctor/json-pglite-degraded`, `doctor/json-no-config`, `doctor/json-postgres-unreachable`, `doctor/json-postgres-unreachable-fast`.

No new golden capture was made. Earlier-cut environment notes do not prove these late-cut assertions have the same cause.

### P07: separate baseline and load findings

Doctor remote parity and owner refusal need matched current cut/G/master failing assertions before exemption. Skills-loop durability at 9.4 is historical shard-only because all recorded solo arms pass. No placement action is justified for that row. Neither score pattern is proof of a product defect.

### P08: masterOnly coverage and Postgres routing remain broken

`test/engine-parity/coverage.tsv` has overrides at 5.1a/5.1c, canceled at 5.1d; master then persists. Regenerate exact per-cut coverage from the cut's test/method tree, not a final inventory imposed early. At 9.4 current coverage test is **4/2**, confirmed: generated coverage differs, and first missing Postgres row is `test/engine-parity/access-flag.test.ts`.

`test/postgres-unit-arms.txt` has no override and stays master even at 9.4. Current scan:

| Cut | Unlaned arm violations | Stale list rows | Total |
|---|---:|---:|---:|
| 8.7 | 461 | 2 | 463 |
| 9.4 | 548 | 2 | 550 |

Generate a per-cut list of **present arm-bearing tests**. Remove the two deleted ordinary test names `test/belief-ledger-restore.test.ts` and `test/cli-page-writes.test.ts`; do not remove their live replacements/coverage. Use final G list at final cut only if the generator/scanner verifies it. This repairs extra cut failures independently of historical G-red coverage.

### P09: regenerate the existing per-cut smoke override

Current engine-surface test **10/1** reports **80 newlyUncovered members**, zero nowCovered entries. The intended existing mechanism is `docs/handoff/parts-cutter/uncalled.ts`, which computes the exact cut's UNCALLED list and inserts a seeded-PGLite SMOKES body for every entry. Its read-only `--check` reports **80 members, file would change**. An independent read of the library finds **961 existing smoke bodies and zero missing bodies for these 80 members**.

Regenerate and pin the exact per-cut coverage-test override using this existing library, retaining the equality/shrink-only assertion and a real smoke for each uncalled member. No new authored smoke is needed for this 8.7 set. Recompute after the 48 P01 test overrides because new caller references can shrink the list. Forward/reverse smoke-block and typecheck validation remain undone; `--check` is diagnostic, not a generated or tested repair.

An initial alternative was to advance 16 late caller/parity test files; those files do contain references but bring unnecessary dependency/ownership changes. That alternative is **superseded** by the verified existing per-cut smoke generator. Earlier-cut missing-smoke work in the brief is separate; zero missing at 8.7 does not prove zero missing at 5.1c/5.1f.

### P10: S5b swap-plan tests land before S5b source

Current engine-swap test **42/9**, confirmed; historical **41/10**. Source command/plan/readiness and guide remain master until **9.1**. Move these existing hub keys **5.1i -> 9.1**:

- `call:describe:engine swap --plan / call:test:prints one JSON plan with names only, never values`.
- Both old/new human-plan replacement keys: `the human plan names the verdict, every criterion and the deferred items, and no value` and `the human plan names the verdict, every criterion, the policy, the capability report and the write pause, and no value` under the same describe.
- `... / call:test:the human plan states the way back, its known limits, what failback does not carry and the fingerprint rule`.
- **Both** multiline `call:test.each([ ... ]):%j is refused as usage, before the brain is opened` keys under that describe (old master and G table). Select exact existing JSON keys; their table bodies differ.
- Under `call:describe:the swap report names each write type criterion 5 does not compare`, all `var:RUST_LOSSES / ...` units (shell + five entries), and `var:MIXED_LINES / ...RUST_LOSSES`.

Keep the already-correct every-write-family coverage test at **5.1c**. Do not advance the entire run/failback source merely to make premature tests pass. No placement proposal applied or validated.

### P11: exact existing policy entry, not weakened security

Current policy test **46/3**: policy has 38 entries versus 39 and lacks the last exact anchored doctor `fences/deterministic` entry. `.gstack/pregate.json` is master until 9.4 while tests are early. At minimum override with exact G policy from **8.7**, keeping its narrow original pattern and two golden paths. Earlier timing should follow actual deterministic fixtures. Do not add wildcards or change scanner policy semantics.

### P12: owner IPC generation mismatch spans several symptoms

`whole-op.ts`, owner-ops, protocol and forwarding tests are G by 8.7 (most forwarding at 5.4), but **client.ts/server.ts/election.ts stay master until 9.3**. This is a coherent source-generation mismatch, not permission to reimplement IPC.

Bounded late-cut candidates:

1. G client/server overrides from **8.7**, plus G test overrides for rust-owner-ipc and remote-mark-tools; retain normal 9.3 file landing. Pair confirming-reads `var:OWNER_IPC_WHOLE_OP_CONFIRMING_READS / runOperation` **9.3 -> 8.7**. Audit dependent refusal/confirmation rows, including worktreeClaimStore/writerAdminStore, before claiming closure. Protocol and owned-brains helpers already land earlier.
2. G election `function:electOwner` and `ElectOptions.onLock` with RustEngine `_openAdmitted`/`_openVerified` units: the latter remain 9.3. Current shell test **18/2** connects while owner store open is pending; G election calls onLock before serving, then undoes admission on failure. Ensure the matching shell source units accompany election, not just the test.
3. G election `createStore` branch must accompany missing-store caller/guard units. This guards against creating an empty directory for an existing brain. Historical missing-store command test passes on G, not validated with an addon here.
4. G client/server import existing `src/core/peer-cred.ts` instead of CLI-socket peer-cred. Current serve-cli-socket-off **2/1** loads the CLI-socket module via old owner IPC even when the feature is off. This import placement explains that symptom without changing serve product behavior.

Exact minimal source-unit closure for all historical owner failures is **not yet verified**. The 22 historical forwarded-write failures are cut-caused (G 29/0), not red-on-G. Aligning at first-needed 5.4 requires the first-cut owner's coordination; a local 8.7 override is only the bounded proposal here.

### P13: ordinary Rust tally file is absent, not merely miscounted

`test/engine-parity/rust-tally.tsv` is masterOnly, **absent in master**, G blob `ffe7df7dd6219573e9320257aa894315ca39acd6`, and has no overrides. Therefore it stays absent through 9.4. Current tally test **7/1**, confirmed, fails ENOENT for that path; managed-tally roundtrip passes.

Convert `proof/rust-tally/meas-<cut>.tsv` rows (`cut,file,equal,stopped,diverged`) into the checked-in pin format (`file,equal,stopped,stop_reason`), preserving justified stop reasons only while stopped remains nonzero. Raw measurement files are **not** direct-copy pin blobs. Add per-cut override text, then validate with the matching cut addon and without record mode. A successful serializer roundtrip does not establish real parity counts.

### P14: refusal matcher source stays late

`test/scripts/capability-refusal-rule.test.ts` advanced two cases at 5.1i, but `scripts/capability-refusal-rule.ts` stays master until 9.1. Live **12/2**, confirmed: callback-returned promise flow and fallback before refusal rethrow both return zero findings instead of one. Pair existing G matcher functions with tests (bounded G source override at **8.7** through 9.1); do not relax expectations. Imports/helper closure must accompany any hubification.

### P15: CI split is a separate deliverable; baseline red cannot hide stale workflow

The companion CI placement audit recommends splitter/routing guard and five helper units **PR-B -> 5.1a**, replacing the legacy masterOnly rust-engine.yml override with cumulative two-Darwin-cell per-cut texts and synchronized docs/weights. Do not keep final-inventory assertions unchanged before their input files exist. Full inventory expectations require 9.4; focused earlier guard texts prove only the cut's actual inventory. Reclassify structural suites after moves. Remove PR-B only after proving it empty.

This triage independently verifies that the current plan keeps routing test at PR-B and the workflow masterOnly override active from PR-B; the detailed CI audit owns full split implementation verification. No fresh workflow test run is claimed here. The historical addon-workflow G-red row has **15 more failures on cut** and stays in scope.

### P16: separate CLI workflow is absent at 8.7

The CI audit's suggestion to retain this test at 5.1i does not solve its independently observed dependency gap: `.github/workflows/rust-cli-parity.yml` is **absent until 9.3**, whereas the entire new workflow test hub is at 5.1i. Proposed coherent placement: move the **entire test hub 5.1i -> 9.3** with its workflow, and override `docs/ci-event-parity.md` with the existing workflow classification row from **9.3** until full doc landing at 9.4. The workflow explicitly runs a CLI parity file whose new text lands at 9.2. An earlier workflow alternative needs a dependency-complete per-cut workflow, not an unchanged early guard and an absent file.

### P17: raw-read guard baseline and typed source must align

At 8.7 scanner has **12 violations**, while 9.4 passes (98 raw calls, 73 baseline rows, 70 known-gap rows):

- Stale reason citation for `serve-health.ts:73`.
- `serve-http-clients.ts:21`.
- `serve-http-mcp.ts:347,522,555,598,654,681`.
- `serve-http-metrics.ts:263`.
- `serve-http-webhooks.ts:304,646`.
- `src/mcp/source-preflight.ts:47`.

Those G source files land at **9.3**, but baseline/guard already land earlier. Prefer moving dependency-closed existing typed source units by 8.7 and using a valid cut-specific citation for health. Minimal unit extraction is unresolved. Do not invent refusal-handled exemptions for raw calls that actually lack a valid guard. If no plan-only existing-source closure works, record a product defect/blocker rather than widening baseline policy.

### P18: shard inventory is one exact obsolete entry

Current unit-shard-budget **2/1**, confirmed: `MEMORY_HEAVY_UNIT_FILES` names deleted `test/belief-ledger-restore.test.ts`. `scripts/sharding.ts` G is delayed to 9.4, but the deletion lands at **5.1i**. The only executable master/G diff removes that entry; the replacement is serial and must not enter unit spreading. Place this existing metadata change at **5.1i**, or bounded exact G override from 8.7.

### P19: producer now passes selected cases but four G tests remain late

Current 8.7 producer is **90/0**, unlike historical failure. Preserve exemption test at 5.1a. Four existing G test additions still at 9.3 should move with their source members:

| Existing describe / test suffix | Proposed cut |
|---|---|
| raw SQL and unmapped writes / upsertChronicleRow publishes the one chronicle_page_state row it decides, keyed by the table's primary key | 5.10 |
| members that write more than their arguments name / trust allow add and remove report the allow rule row they wrote, by id | 6.7 |
| write map coverage / the stale-fact embedding install publishes a facts relation item, as its raw UPDATE did, never an invalid (unmapped) write | 7.1 |
| write map coverage / the typed reads the doctor and the purge parity cases added are read-only (no write plan) | 5.6 |

The last test names listPurgeTombstones (5.3), listHostRepositoryRoots and listPendingGitEffectPaths (5.6) across adapter, store and member-access maps. Latest availability is **5.6**. Earlier-cut coordination remains required. 90 passing tests do not validate these four omitted G tests.

### P20: shadow child seeded override still missing

`src/shadow/child.ts` remains whole G at 9.2. G's openRustEngine call supplies `seeded: true`; the manifest's planned next repair describes a narrow early override. Propose that existing one-line behavior placement from **5.1a**, not the entire later child source. Later follow-child allocator/swap-fence controls and helper fixtures need coherent feature timing. No real-addon shadow-follow test was run; the original count anomaly prevents a more precise claim.

### P21: shadow write-compare failure is a late helper pin, not main test text

Current PGLite test **258 pass / 1 fail / 60 skip**, confirmed. Main test's executable master/G text is the same. `src/shadow/write-capture.ts` is G at 5.1a with **18 JOURNAL_MEMBER_STATEMENTS entries**, while `test/helpers/shadow-write-compare-scenarios.ts` stays master until 9.2 and asserts the old **8-entry** list.

Pair the existing G helper case `the journal members the sampler treats as bookkeeping send only the statements it judged: each typed member, on both dialects, sends exactly its mapped statements and nothing else` under `function:defineWriteCompareScenarios` with its source inventory at **5.1a**; bounded exact helper-unit override from 8.7 is a candidate. Include its existing imports and helper recorder adaptation. Do not blanket advance the entire 9.2 helper (it contains additional unrelated tests/features). This corrects the earlier unverified hypothesis that p16 write-map placement alone repaired shadow-write-compare.

### P22: collation guard sees five old source queries

Current test **1/1**, confirmed. Offenders are `diag.ts:63 ORDER BY id`, `diag.ts:86 ORDER BY 1, 2`, `serve-http-webhooks.ts:196 ORDER BY id`, `status.ts:519 ORDER BY id`, `people/synthesize.ts:64 ORDER BY id`. Guard lands 8.3; G source typed rewrites land **9.4**, except webhooks **9.3**. Pair the existing source rewrite units with guard timing, or at minimum dependency-closed 8.7 overrides. Minimal source-unit closure is unresolved. Do not alter SQL semantics or narrow the guard to ignore genuine rows.

### P23: unowned-refusal tests need existing typed checkpoint source

Current test **14/2**, confirmed. `src/core/backfill-base.ts` stays master to 9.4 while test is G at 8.2. Old getCheckpoint falls back after raw refusal (examined 3 instead of 0); old clearBackfillCheckpoint leaves cursor value 5. G uses existing readStoredConfigValue and unsetConfig with capability refusal rethrow.

Hub `function:getCheckpoint`, `function:clearBackfillCheckpoint` plus used existing import, and place **9.4 -> 8.2** with the tests (bounded 8.7 override alternative). Do not rewrite product behavior; move the already-existing G source changes.

### P24: refusal guide row must accompany error vocabulary

Current write-refusals coverage **2/1**, confirmed: only missing code row `engine_capability_missing`; all linked anchors pass. WRITE_ERROR_CODES G addition lands **6.7**, but guide G lands 9.2. Add existing row via doc override from **6.7**, keeping unrelated guide content at 9.2.

### P25: package script registration stays master forever

Current run-verify-parallel **17/1**: missing registered guard `check-rust-raw-reads.ts`. `package.json` is masterOnly with no matching G override. The **only** executable master/G package diff is:

`"check:rust-raw-reads": "bun scripts/check-rust-raw-reads.ts",`

Add exact G package override from **5.4**, the guard introduction (at minimum by 9.4). No version/dependency/lockfile change is required. This is registration, not a new guard implementation.

## Evaluated hypotheses: disposition and why

1. **All late failures are stale tests:** rejected as a blanket claim. Historical G-copy fixes 55 at 8.7, but eight still fail after copy and 37 identical-test-text files pass only with the complete source tree. Live guard/source mismatches reproduce.
2. **The 37 same-as-G rows are baseline-red:** rejected. Original TSV G scores are green; the phrase means identical test text.
3. **p16.3 already repaired every historical failure:** rejected. Three selected files now pass, several generated checks pass, but 20 focused file/cut pairs still fail. Manifest explicitly lacks full-unit p16.3 results.
4. **masterOnly preserves harmless baseline metadata:** rejected. Ordinary tally absent in base stays absent at 9.4; package registration and Postgres lane lists demonstrably remain stale.
5. **Move all G source early to satisfy tests:** rejected. Swap/run/failback implementations have intended later ownership and dependency/line-cap consequences; delay premature test/inventory units or pair minimal existing source units instead.
6. **A G-red score waives the entire file:** rejected. Coverage has one extra cut failure and addon workflow has 15 extras. Exact assertion matching still required for baseline attribution.
7. **Calibration only needs a typed-profile mock:** rejected. G mock alone needs typed source; old mock also enters trusted owner identity and fails on a different typed member. Pair source/test coherently.
8. **Owner failures are only changed test expectations:** rejected. Shell startup fence and disabled-CLI-socket import reproduce source-generation gaps; old election lacks onLock/createStore behavior, while new forwarding API is already active.
9. **Shadow-write-compare was fixed by the p16 write map:** rejected for current file. Live failure is the 8-versus-18 helper bookkeeping pin. Producer's selected cases do pass, a different outcome.
10. **Doctor goldens are environment-only:** unproven/rejected as exemption. Historical G/master pass; no exact current failure capture or matching baseline was collected.
11. **Every original failing-file row reproduces alone:** rejected for skills-loop durability from its own recorded solo pass. Other original count conflicts are preserved, not normalized.
12. **Zero initial diff meant source equality:** rejected after missing-object stderr was found. Pinned G was fetched and all relied-on comparisons repeated.
13. **Synthetic Git-list docs test is an official pass/fail receipt:** rejected. It is a diagnostic for locating references, explicitly separate from real-cut verification.
14. **The 80 uncovered members require advancing many caller tests or writing new smoke bodies:** rejected after inspecting the intended smoke generator. All 80 already have bodies in the existing library; the missing piece is a per-cut filled test override, followed by forward/reverse/typecheck validation.

## Validation matrix

The TSV is authoritative for exact per-file counts and distinguishes live runs, constituent generator evidence, historical repairs, and not-run rows. No proposal is marked passing. Every live focused failing file listed there was confirmed once on identical static text. None of the tested passes was repeatedly rerun.

| Current static check | 8.7 | 9.4 |
|---|---|---|
| classify-tests --check | pass | pass |
| build-public-surface --check | pass | pass |
| generate-flag-registry --check | pass | pass |
| build-adapter-digests --check | pass | pass |
| check-page-body-readers | 4 violations | pass |
| check-postgres-lane-coverage | 463 violations | 550 violations |
| check-rust-raw-reads | 12 violations | pass |

Required follow-up before closing rows: official cut reconstruction/blob and bounded checks; standalone before/after file runs on all required arms; dependency closure for owner/source unit proposals; exact assertion matching for baseline reds; generated fixture capture rather than hand-written expected output; measured Rust pins in the correct format with required addon and no record mode; source-line-cap/A1 comparison by the implementation owner. The 5.10/6.8 tables were read only as overlap cross-checks and remain owned elsewhere.

## Delivery and cost boundary

Deliverables are the proposed TSV and this findings file. No official readiness claim is made for implementation, CI split, parity, all-cut goldens, publication, or memory-cap measurement. This task started no virtual machines and no subagents. Metered task cost was not available, so no dollar estimate is supplied. Lesson: inspect active override precedence and source/helper inventories before classifying old same-text or G-red rows.

0 VMs left.


## Appendix: exact document-reference placement diagnostics

This is the 49-reference synthetic tracked-file diagnostic, grouped into 33 distinct targets across 12 documents. Retain valid existing cut text and introduce only the listed future references at their target cuts.

| Document | Current doc landing | Absent target -> target landing |
|---|---|---|
| `docs/architecture/key-files/canonical-reconciliation-continued.md` | 8.3 | `test/engine-parity/sync-admission-effects.test.ts` -> 9.3; `test/engine-parity/sync-pass-pages.test.ts` -> 9.3; `test/engine-parity/sync-run-reads.test.ts` -> 9.3 |
| `docs/architecture/key-files/commands-3.md` | 8.3 | `test/engine-swap-policy-dec3.test.ts` -> 9.2; `test/engine-swap-refusals-s5b.test.ts` -> 9.2; `test/engine-swap-run.serial.test.ts` -> 9.2 |
| `docs/architecture/key-files/commit-notifier.md` | 6.4 | `test/engine-parity/first-due.test.ts` -> 9.4; `test/engine-parity/sync-requests.test.ts` -> 9.4 |
| `docs/architecture/key-files/core-ai.md` | 8.3 | `test/engine-gateway.serial.test.ts` -> 9.3 |
| `docs/architecture/key-files/engines-2-continued.md` | 8.3 | `test/engine-parity/remote-access-matrix.test.ts` -> 9.3; `test/engine-parity/search-caller-refusals.test.ts` -> 9.2 |
| `docs/architecture/key-files/engines-2-last.md` | 8.3 | `test/enforced-member-folder-view.test.ts` -> 9.3; `test/engine-parity/enforced-member-reads.test.ts` -> 9.3; `test/engine-parity/page-mutation-reads.test.ts` -> 9.3; `test/engine-parity/repair-facts-previews-2.test.ts` -> 9.4; `test/engine-parity/repair-history-kinds.test.ts` -> 9.4; `test/engine-parity/repair-runner.test.ts` -> 9.4; `test/engine-parity/repair-takes-timeline.test.ts` -> 9.4 |
| `docs/architecture/key-files/engines-2-more-continued.md` | 8.3 | `test/engine-parity/bench-save-repro.test.ts` -> 9.4; `test/engine-parity/bound-write.test.ts` -> 9.4; `test/engine-parity/extract-takes-reads.test.ts` -> 9.2; `test/engine-parity/facts-purge-sites.test.ts` -> 9.2; `test/engine-parity/managed-write-scope.test.ts` -> 9.4; `test/engine-parity/remote-links.test.ts` -> 9.4 |
| `docs/architecture/key-files/engines-2-more.md` | 8.3 | `test/engine-parity/access-tokens.test.ts` -> 9.3; `test/engine-parity/facts-repair.test.ts` -> 9.2; `test/engine-parity/oauth-clients.test.ts` -> 9.4; `test/engine-parity/repair-history-kinds.test.ts` -> 9.4; `test/engine-swap-store-fence-owner.test.ts` -> 9.2; `test/rust-owner-failover.test.ts` -> 9.3 |
| `docs/architecture/key-files/engines-2.md` | 8.3 | `test/engine-parity/search-caller-refusals.test.ts` -> 9.2 |
| `docs/architecture/key-files/files-and-sync-1.md` | 8.3 | `test/engine-parity/source-resolver-reads.test.ts` -> 9.4 |
| `docs/architecture/key-files/memory-purge.md` | 7.3 | `test/engine-parity/facts-purge-sites.test.ts` -> 9.2 |
| `docs/architecture/key-files/skills-continued.md` | 8.7 | `test/openclaw-skill-plugin-session-classes.serial.test.ts` -> 9.3; `test/openclaw-skill-plugin-session-state.serial.test.ts` -> 9.3; `test/openclaw-skill-plugin.serial.test.ts` -> 9.3 |

## Appendix: exact late swap and producer unit keys

These are existing plan keys, not new test text. Both old/master and G usage-table and human-plan replacement keys move together so the old version stays through 8.7. Newlines inside usage-table keys are preserved by JSON encoding.

### test/engine-swap-cli.test.ts

```json
[
  {
    "key": "call:describe:engine swap --plan / call:test.each([\n    [['--to', 'rust', '--yes'], '--yes needs --expect'],\n    [['--to', 'rust', '--plan', '--resume'], 'Use one of'],\n    // Failback resumes on the hash its record approved, so a supplied hash would be ignored: refuse it instead.\n    [['--to', 'pglite', '--resume', '--expect', 'abcd1234abcd1234'], '--resume --expect'],\n    [['--to', 'postgres', '--resume', '--expect', 'abcd1234abcd1234'], '--resume --expect'],\n    [['--to', 'rust', '--bogus'], 'Not a flag of engine swap: --bogus'],\n    [['--to', 'mysql', '--plan'], '--to mysql is not an engine'],\n    [['--plan'], '--to (missing) is not an engine'],\n  ]):%j is refused as usage, before the brain is opened",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:engine swap --plan / call:test.each([\n    [['--to', 'rust'], 'add --plan'],\n    [['--to', 'rust', '--yes', '--expect', 'abc'], 'not supported yet: --yes --expect'],\n    [['--to', 'postgres', '--plan'], '--to postgres is not available'],\n    [['--plan'], '--to (missing) is not available'],\n  ]):%j is refused as usage, before the brain is opened",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:engine swap --plan / call:test:prints one JSON plan with names only, never values",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:engine swap --plan / call:test:the human plan names the verdict, every criterion and the deferred items, and no value",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:engine swap --plan / call:test:the human plan names the verdict, every criterion, the policy, the capability report and the write pause, and no value",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:engine swap --plan / call:test:the human plan states the way back, its known limits, what failback does not carry and the fingerprint rule",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:the swap report names each write type criterion 5 does not compare / var:MIXED_LINES / ...RUST_LOSSES",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:the swap report names each write type criterion 5 does not compare / var:RUST_LOSSES / #shell",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:the swap report names each write type criterion 5 does not compare / var:RUST_LOSSES / Named loss: embedding vectors on a Rust brain install only into a plain float vector column; half-precision columns are refused (engine_capability_missing) instead of stored, so such a page stays unembedded. As on the other chunk writes, a batch with a vector of another width than the configured embedding_dimensions (1536 when unset), or with a value too large for a 32-bit float, is refused whole (invalid_argument) and nothing in it is stored.",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:the swap report names each write type criterion 5 does not compare / var:RUST_LOSSES / Named loss: on a Rust brain a write whose process died after it claimed the write and before it committed holds later writes to sources with no owner for its publication lease (365 s by default), because abandoned claims are released at once on PGLite only and dead owners are detected on Postgres only; meanwhile each put ends write_pending (exit 10), and the first write after the lease ends replays the dead write, then the queued ones. Nothing is lost.",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:the swap report names each write type criterion 5 does not compare / var:RUST_LOSSES / Named loss: on a Rust brain that another process holds open (a running gbrain serve or any open engine), a gbrain put, add_tag, remove_tag or import from a second process runs in the process that holds the brain and answers as PGLite does, unless a setting that write reads (the schema pack of the target source, the content checks, the chunk or fence cap, the content classifier) differs between the two processes: then it refuses engine_capability_missing (reason owner_settings) and nothing is written; every other journaled save from a second process (remember, forget, timeline and take writes, delete, restore, append, edit, put_pages, capture, revert) refuses engine_capability_missing (reason transactions) at write admission, because a transaction does not cross the owner socket, and no page is written; add_link and remove_link refuse with reason owner_link_writes. Writes from the process that holds the brain are unaffected.",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:the swap report names each write type criterion 5 does not compare / var:RUST_LOSSES / Named loss: on a Rust brain that holds a page stored under a slug with capitals, deleted or not (a seeded or migrated brain; gbrain put stores slugs in lowercase), a page read by that exact spelling refuses engine_capability_missing, even when a live page with the lowercase slug exists; read the page by its lowercase slug.",
    "from": "5.1i",
    "to": "9.1"
  },
  {
    "key": "call:describe:the swap report names each write type criterion 5 does not compare / var:RUST_LOSSES / Named loss: on a Rust brain, every page read (get_page) checks for sync holds by listing every source, reading the state of each one, one after another, and reading every sync-hold record in the brain before it keeps the ones for that page, so one read costs one store call for the source list, one per source, plus one scan of all hold records.",
    "from": "5.1i",
    "to": "9.1"
  }
]
```

### test/shadow-follow-producer.test.ts

```json
[
  {
    "key": "call:describe:members that write more than their arguments name / call:test:trust allow add and remove report the allow rule row they wrote, by id",
    "from": "9.3",
    "to": "6.7"
  },
  {
    "key": "call:describe:raw SQL and unmapped writes / call:test:upsertChronicleRow publishes the one chronicle_page_state row it decides, keyed by the table's primary key",
    "from": "9.3",
    "to": "5.10"
  },
  {
    "key": "call:describe:write map coverage / call:test:the stale-fact embedding install publishes a facts relation item, as its raw UPDATE did, never an invalid (unmapped) write",
    "from": "9.3",
    "to": "7.1"
  },
  {
    "key": "call:describe:write map coverage / call:test:the typed reads the doctor and the purge parity cases added are read-only (no write plan)",
    "from": "9.3",
    "to": "5.6"
  }
]
```
