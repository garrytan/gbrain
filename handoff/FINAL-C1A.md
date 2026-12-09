# Current C1a checkpoint — OWN and neon repairs

TL;DR: Pushed b7d7ac3e32859d3479daea9771a1ab2940131930 resolves the 47 diagnosed OWN failing tests plus five missing coverage cases. We learned that admission needed the guarded outer transaction. You should start the owner-run neon delta against c6bebb2250; do not call the new head merge-green before its required checks.

## Final publication

- One normal product push: c6bebb2250 -> b7d7ac3e32859d3479daea9771a1ab2940131930.
- One no-FF master merge in this repair batch contains bb0f99b1c7af64e953e44cae75904f248e078855. Generated plugin conflict resolved by regeneration from merged sources.
- Post-push fetched-master no-undo PASS 0/41. No force push, rebase, stash, amend, CI dispatch or GitHub comment.
- Neon cd87c9e0 returned FIX; both new items are resolved: six SELECT/locking-read members are read-only (13 writers remain unmapped), and the orphaned facade comment is removed.
- Old CI 48375837487 tests c6bebb2250, not the new head. Earlier cancellation attempts failed with HTTP 403. Latest owner ruling leaves it untouched. Exact-head cheap/Rust checks and new neon remain pending; no merge occurred.
- Deferred Part 5 head 2151f1d7d1 was NOT merged. When Part 5 lands, preserve the union of every write-map entry. Owner reports inherited shadow census and MCP refresher fixes in 493fe45b00 / PR 11311; those fixes are not pulled in separately here.

## Counts per fix (pass/fail)

| Fix | Before and isolated revert | Green and restored |
|---|---:|---:|
| Guarded admitJob, unchanged zero-job tests | 4/2 | 6/0 |
| Embed typed vector-column fixture, five suites | 3/18 | 21/0 |
| Entity typed retirement fault injection | 22/3 | 25/0 |
| Turn-context fact provenance fixture | 21/1 | 22/0 |
| Facts-meta fact provenance fixture | 9/1 | 10/0 |
| Dispatch metadata typed reads | 2/5 | 7/0 |
| Rerank notice typed reads | 6/7 | 13/0 |
| Readiness typed SQL recording/fault bridges | 12/10 | 22/0 |
| N3 coverage, three new cases | 20/1 | 24/0 |
| Doctor-stall coverage, two new cases | 29/1 | 32/0 |
| Six shadow reads emit zero committed-write observations | 0/1 (received 6 writes) | 1/0 |
| Canonical doctor member fold | 0/1 targeted | 11/0 full census |
| Census augmentation removal | 0/1 targeted | 11/0 full census |

The 47 failing tests across 12 suites and five missing coverage cases use different denominators. They are not 52 failed tests. No assertions were loosened: readiness checks the complete four-element parameter array. Autopilot tests were unchanged.

## CI-carry local gates

- Typecheck PASS; check:regen-all PASS, all 25 generated artifacts fresh.
- Shadow PGLite 90/1: only PART 5 BASE's 197-member census remains. PostgreSQL twin 25/0.
- Quote coverage isolated 42/0 across PGLite/PostgreSQL after master merge. An earlier combined invocation caused mock.module contamination (92/4); isolated file and both merge parents were 42/0. Do not count that combined run as a product failure or hide the wasted run.
- Receipt parity served both PGLite/PostgreSQL arms (2 each); prior required Rust receipt parity 2/0. Receipt-map values and coverage.tsv are byte-identical across the canonical fold.
- Adjacent owner-block coverage 22/0; engine cache proxies 13/0.
- No full local suite or verify ran for this repair batch. Cargo N/A: Rust implementation unchanged. No shadow comparator implementation changed.
- Raw whole-doctor JSON byte identity remains unclaimed because runtime fields differ; no output normalizer or output change was introduced.

## Remaining failure classification

OWN: no identified unresolved failure after local repairs. PART 5 BASE: current shadow legacy census; historical config registry, capability/abort census, MCP refresher, belief-history fixture, remote-read-floor, A12 and segmented-evidence failures remain classified as before. Old CI is not evidence for the repaired head. Salience/link failures on master were owner-reported, not freshly reproduced in this batch.

## Cleanup

/code fell from 21% to 12% after removing about 8.5 GB of full-suite build scratch. Tested addon preserved. Root 24%. Scratch PostgreSQL stopped; isolated implementation worktrees removed after integration. No external VM was created: 0 VMs left.

## Earlier Delta 3 evidence (historical; superseded head and mappings below)

# C1a Delta 3 final verification

TL;DR: Delta 3 resolves all identified OWN failures. We learned that the full PostgreSQL gate exposed two stale test seams and receipt reads that lost the doctor deadline. You should integrate the checked head and retain the classified PART 5 BASE failures, not treat the gate as fully green.

## Changes

- PostgreSQL reopened setup seeds embedding identity before initSchema. Fresh PostgreSQL explicitly returns [] from listEmbeddingStores. Temporary PGLite fixture uses tmpdir().
- New three-engine test calls listEmbeddingStores and readFreshContentDatabase inside a transaction after initSchema. Rust now carries the root SCHEMA_INITIALISED marker into its transaction StoreBrain.
- Initial and reset Rust parity arms both call initSchema. A randomized source-consistency guard pins the two calls; this is a plain consistency check, not a claim of a reproduced randomized live failure.
- Added exactly 19 C1a names to UNMAPPED_WRITE_MEMBERS, from the write-map test's 216-name output minus integrated part 5's exact 197-name output. memberKind remains unmapped; no shadow-comparator behavior changes. The inherited 197 entries are untouched.
- Added missing findPagesByTitles to the MCP backup-nag fake engine. This repairs 12 C1a-caused failures; the two frozen-base refresher failures remain.

## Red / green / revert / restore

| Fix | Before | Fixed | Isolated revert | Restored |
|---|---|---|---|---|
| PostgreSQL identity seed | Three-arm setup 9 pass / 1 fail | 11 / 0 | Seed line removed only: reopened case 0 / 1 | Full three-arm setup 11 / 0 |
| Transaction schema mark | New three-arm transaction case 0 / 1, SQL succeeds and Rust fails | Full setup 11 / 0 | Root marker propagation removed only: 0 / 1 | Full setup 11 / 0 |
| Initial/reset harness consistency | Randomized seed 7 guard 1 / 1 | 2 / 0 | Initial initSchema removed only: 1 / 1 | 2 / 0 |
| C1a write-map registration | 216 missing vs frozen part-5 197 | Exact remaining set equals inherited 197; new 19-name regression passes 1 / 0 | Registration-only revert fails the new regression | Restored regression 1 / 0 |
| MCP fake engine | 0 / 14 | 12 / 2 BASE failures | Fake method removed only: 0 / 14 | 12 / 2 BASE failures |
| Receipt read deadlines | Registry 41 / 1; added probes 1 / 2 | 3 / 0 | Facade-only revert 1 / 2 | 3 / 0; full file 44 / 0 |
| Fact-source failure proxy | Full file 20 / 1; focused case 0 / 1 | Focused 1 / 0 | Seam-only revert 0 / 1 | Focused 1 / 0; composed file 21 / 0 |
| Projection readiness SQL recorder | Full file 14 / 1; focused case 0 / 1 | Focused 1 / 0 | Seam-only revert 0 / 1 | Focused 1 / 0; composed file 15 / 0 |

All failures and full outputs are retained in local delta3 proof logs. Neither a baseline failure nor a typed refusal is counted as executed successful behavior.

## Gate table

| Gate | Result |
|---|---|
| setup-identity, PGLite + real PG17 + required Rust | 11 passed / 0 failed; Rust 10 equal and 1 expected typed refusal |
| Typecheck on pushed c6bebb2250 | PASS standalone after verify timeout |
| Verify | Earlier integrated a6108016c5: 111 passed / 0 failed / 1 self-skip (57s). Pushed c6bebb2250: 110 passed / 1 typecheck timeout / 1 self-skip; standalone typecheck recovery PASS. The other 110 passed checks were not repeated. |
| cargo fmt --check | PASS |
| Full Rust-arm engine-parity directory | PASS 257/257 files after initial/reset fix; final Postgres-only receipt adapter follow-up did not change Rust behavior |
| Full test/postgres-unit-arms.txt on real Postgres | 1219/1219 unique listed paths accounted. Initial final recovery 1214 passed / 5 failed; two OWN seams restored, inherited salience fixed by master: composed 1217 passed / 2 PART 5 BASE failed / 0 skipped. This is full coverage plus focused follow-ups, not a second full run at the final head. |
| Idle retrieval / isolated SCRAM authentication | 5/0 and 12/0 |
| Receipt deadline / pre-v347 PostgreSQL | 44/0 and 3/0 |
| Master salience follow-up | 6/0 after merging upstream wall-clock fix |
| Latest master integration follow-up | 27/0 across pricing, retired-meeting writers and usage-ledger admin |
| Post-push no-undo | PASS 0/39 against fetched origin/master 8b5bce24d40bac71b29835c872f3c9ad873e6fa9 |

The first 151-file partial Rust pass preceded the initial/reset addon and does not substitute for the final full directory run.

## Part 5 bounce registry: PART 5 BASE versus OWN

Ran every file in a separate PGLite process on current C1a and frozen integrated part 5 2757db49f99e7bc319d099c4373258f296ef3db4. The baseline rejects the current snapshot by hash and cold-initializes. No baseline typecheck polluted the main incremental cache.

| File | C1a | PART 5 BASE | Classification |
|---|---|---|---|
| shadow-follow-producer | 90 pass / 1 fail | 89 / 1 | Same exact inherited 197-name omission set; added C1a regression passes |
| config-reader-keys-registered | 17 / 2 | 17 / 2 | PART 5 BASE: persistence.writer_admin_lock and doctor checkpoint parameter |
| hybrid-arm-rethrow | 12 / 1 | 12 / 1 | PART 5 BASE: capabilityMissing caller scan omits legacy-part5-surface.ts |
| decide-read-request-abort | 48 / 1 | 48 / 1 | PART 5 BASE: hasSharedSkillPack missing abort-registry case |
| mcp-backup-nag.serial | 12 / 2 | 12 / 2 | PART 5 BASE: two cache refresher cases |
| engine-landing-members-pages | 40 / 1 | 40 / 1 | PART 5 BASE: readBeliefHistoryRows fixture seeds invalid JSON fact:1 |
| large-pages/segmented-evidence | 4 / 1 | 4 / 1 | PART 5 BASE: far-apart segmentRegions window lookup |
| belief-ledger-privacy / belief-ledger-purge / typed-belief-privacy | 4 / 8 / 8 pass | Same | PASS |
| known-as-of-owner-r94 / schema-field-usage-typed-members | 1 / 1 pass | Same | Supplemental PASS |

OWN failures after fixes: 0 in the completed bounce registry. Do not claim all tests green: the named PART 5 BASE failures remain for the successor owner. The pre-existing bumpPageRetrievals map entry at eba73857b3 is not part of this correctness-registration delta.

## Integration, scope, storage

Merged moved origin/master fed2c62b85 with one plain --no-ff at 576a18e119. No rebase, amend, stash, force push, PR, CI dispatch, comments, bot contact, or configured/production GBrain calls.

Delta-only accounting excludes all master merge contents: +59/-9 in 12 files against the first integration merge 576a18e119, restricted to the 12 Delta 3 paths. Source-only +6/-2; tests and coverage +53/-7. The two receipt read delegates now use the bounded executor; transaction schema marking and 19 correctness registrations comprise the other source changes. Source comparator behavior unchanged. Storage remains receipt key prefix 0x34 (ASCII 4), existing layouts unchanged. TS purge lifecycle untouched.

Original five gaps unchanged. Native source receipt cascade works; page-purge receipt cleanup and the two unstored-field behaviors remain explicitly owned gaps in c1a-gaps.tsv.

Required follow-ups:

fold the people-promotion receipt members back into the doctor member map and interface when that part lands; remove src/core/rust-engine/register-people-promotion-receipts.ts

census reader: augmentation support can be removed when the receipt members fold back into the doctor map

## Machine cleanup

Before Delta 3 /code 21%, root 22%. Final pre-cleanup /code 21%, root 24%. Preserve final addon and needed target cache; no cargo clean. Stop scratch PostgreSQL and remove scratch worktrees after completed gates.

## Final state

Both confirming reviews reported; no third review requested. C1b remains a separate session. Final product head and post-push no-undo receipt appear below.

## Full PostgreSQL gate findings and recovery

The full PG list found an OWN gap not visible in the subset: the doctor deadline registry included both receipt reads but the test omitted them, and their Postgres facade delegated directly to executeRaw, losing the ambient deadline. Added the two CASES and routed the two reads through engineRead's deadline-bound executor. No shadow comparator change.

- Initial full-file result: 41 pass / 1 fail (missing registration).
- Added receipt probes before production fix: 1 pass / 2 fail (both blocked calls returned after the lock instead of the doctor deadline).
- Fixed 3 pass / 0 fail; facade-only revert 1 pass / 2 fail; restored 3 pass / 0 fail. Final class-typed bridge also passes 3/0.
- Pre-v347 actual Postgres compatibility follow-up: 3/0.
- Initial executor bridge used the object instead of its executeRaw function and failed TypeError; corrected. Moving methods into the typed class first retained object commas, causing a short parse-error window during PG workers. Those file processes must be retried as not executed, never silently counted as passes. Typecheck also rejected a raw opts signature; adapted only the two SQL arguments. Final typecheck and verify pass.
- The original serial PG runner continued after its supervisor stopped, duplicating part of the four-worker continuation. Terminated its remaining process tree at 16:51 UTC. Preserve duplicate evidence but count unique listed paths once. This was wasted work, not extra coverage.
- graduation-target wrong-password failure came from scratch PG trust authentication, not application behavior. Isolated SCRAM recheck passed 12/0; HBA restored byte-for-byte and temporary password cleared.
- retrieval-coverage generation can return null while other database transactions share the server snapshot. Idle follow-up passed 5/0.


## Full PostgreSQL remaining failures

- PART 5 BASE: test/large-pages/segmented-evidence.test.ts current 4/1, frozen baseline 4/1; non-integer segmentRegions assertion.
- PART 5 BASE: test/pathological/a12-withdrawal-mirror-gate.test.ts current 6/6, frozen baseline 6/6; same parked withdrawal-mirror assertions.
- PART 5 BASE historical only: salience rounding differed by one millionth. Master 962558332d replaced wall-clock-sensitive fixture inputs; merged follow-up passes 6/0.
- OWN: zero remaining identified failures. Fact-source proxy now rejects listFactQuotedPageMatches directly. Readiness recorder invokes the shared SQL implementation through its captured raw executor. Both keep the original fail-closed and query-plan assertions.

The full corpus ran across successive heads. Rust directory completed at 0531800bb5; receipt-only PostgreSQL changes followed. PostgreSQL final recovery completed at f95a3524b4, seam checks at ebb2323544, and master integration checks followed. No full rerun is claimed on the final merged commit. No benchmark or paid provider ran.

## Pushed checkpoint

Product head: c6bebb2250ba5d83becd5a4804cffe1cdae9b45b. One normal Delta 3 product push includes both add-ons and subsequent OWN fixes. Master integration merges: 576a18e119, a6108016c5, c6bebb2250. Moved part 5 was not merged, per the later owner ruling.

Full test.yml was dispatched immediately after that push under EMBER-speed-all, which supersedes the earlier no-CI instruction. No PR, comment, bot contact or merge occurred. CI is pending, not green: https://github.com/garrytan/gbrain/actions/runs/48375837487 . Gemini delta-pair review is owner-run and pending; prior confirming review findings were resolved.

Raw PostgreSQL composite test totals: 9361 pass / 7 fail / 50 skip / 1 todo / 0 error. Rust: 1110 pass / 0 fail / 1 skip. File coverage and test totals are different denominators.

Historical doctor output caveat: controlled runs kept 317 checks in the same order and identical batch_retry_health, but full raw JSON was not byte-identical because timing and runtime fields differed. No normalizer or doctor-output change was added. The transaction identity difference named in Delta 3 now passes the three-engine parity check; do not claim that the historical whole-doctor raw-byte comparison passed.

Final status is READY for owner delta review, not merge-ready while CI and the Gemini pair remain pending. Ember never merges.

## Post-push bounce and report publication

All 12 bounce files reran at pushed c6bebb2250 in parallel with up to 8 processes. Results match the table above: 5 files pass, 7 retain only PART 5 BASE failures; OWN 0. Detailed receipts live in /var/tmp/delta3-bounce-postpush-c6bebb2250. Test Report 2270 version 7 uses the existing title Receipt doctor placement verification and status PARTIAL. Full CI remains pending, with no failed job at the last bounded status read.

The local PG17 server is stopped. Both clean scratch worktrees are removed after this handoff push. Final disk before removal: /code 21%, root 24%. No external VM was created: 0 VMs left.

Run recovery disclosure: the interrupted serial PostgreSQL runner completed 299 distinct paths. Continuation retained its first 101 and reran the other 198 as overlap, not extra coverage. The 83 parse-window file failures were unexecuted tests and received designated final retries. Historical full-JSON byte identity is not claimed.
