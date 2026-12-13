# Rust doctor refusal-to-member inventory

## TL;DR

We learned that doctor opens the Rust brain successfully, then many diagnostic readers bypass existing typed reads and call SQL. The first uncaught refusal is `sync_soak_counters`; the CLI catches that check failure as a failed DB-backed run and restarts filesystem-only doctor. Fix that read first only as a separately approved small slice. It is not a complete doctor fix.

- **192 registry entries inspected; 117 have proxy-recorded refusals; 210 intercepted refusal events at 185 first application callsites.** There are also **3 caught guard-only refusal occurrences**, for **213 observed occurrences across both evidence channels**. The three guards belong to entries already in the 117, so they add no entries or propagated errors.
- **12 entries propagate** their first uncaught capability refusal; **105 return check results despite refusals**. Of those 105, **6 return only `ok` checks**, sometimes synthesizing empty/disabled/old-schema interpretations rather than reporting unknown.
- At the 185 observed callsites, **83 have existing served typed alternatives (A)**, **68 have native/NAPI reads that are not served (B)**, **14 need composition with material caveats (C)**, and **20 expose missing native state or SQL-specific diagnostic semantics (D)**. These are callsite classifications, not assertions that replacing the first call makes an entire entry correct on populated brains.
- The smallest first-blocker repair is approximately **8–15 changed production lines plus 100–200 test lines**, using already served `readOpCheckpointRecords`. It needs **neither `rust/` nor protected `member-access.ts` edits**. The counter writer remains separately unsupported; a read-only fix must not claim otherwise.
- A complete doctor port is not an honest caller-only change. **Real native hold-binding state is missing** (`page_id`/`page_candidates`), as are proposal/batch domains and a SQL-equivalent outside-content acceptance fingerprint. Even merely fixing all 12 propagated diagnostics faithfully requires native capability work. The ordinary typed approach to native-only reads also needs **protected admission registration**: all **74 distinct B candidates** are currently unserved and unadmitted.
- **No implementation is authorized or performed.** This is a read-only classification. Repository state remained clean at the pinned head; the off-limits owner brain was not accessed. No PR, external message, merge, or owner-brain operation occurred.

## Pin, evidence, and limits

Repository: `/code/garrytan/gbrain`, branch `vorflux/c1-carry`, HEAD `16960f75734f24195749ce864f87d55f2884d991`.
Pinned source base: https://github.com/garrytan/gbrain/tree/16960f75734f24195749ce864f87d55f2884d991

Authoritative runtime evidence supplied for this investigation:

- `/var/tmp/c1/054/raw/rust-sync-inventory.entries.jsonl`
- `/var/tmp/c1/054/raw/rust-sync-inventory.refusals.jsonl`
- `/var/tmp/c1/054/raw/pglite-sync-inventory.entries.jsonl`
- `/var/tmp/c1/054/inventory-preserve-sync.ts`
- Whole-command output and recorded return codes: `/var/tmp/c1/054/raw/{rust,pglite}-doctor.{stdout,stderr}`, `baseline-summary.jsonl`, `fresh-summary.jsonl`, and `/var/tmp/c1/054/fresh/raw/`.

The harness opens **one isolated brain per engine arm**, then invokes all 192 entries independently in registry order. It catches exceptions outside each entry so later entries can be inventoried. It does **not** create a new brain for each entry, does **not** follow normal stop/deadline/tier gating, and is **not** evidence that a normal ordered doctor executes every later entry. The context is `--json`, non-fast, no fix, all scope, standard context tier, all priorities; the entry's declared registry tier is recorded separately. The single deep entry was independently invoked too.

The initial recorder async-wrapped synchronous methods. The corrected recorder returns synchronous values synchronously, preserves synchronous throws, and captures rejected thenables. Comparing all refusal payloads excluding stack frames gives **identical 210 events in the same order**, with the same per-entry counts and 12 propagated exceptions. Therefore the original wrapping did not cause the observed refusal inventory. This report uses the corrected records; the stable IDs in `callsites.json` were originally grouped from the first capture and were cross-checked against the corrected event sequence.

The engine-method proxy misses free-function guards. It also records a nested transaction failure as the top-level `transaction` rejection; that does not imply transactions themselves are unsupported. Source-reachable conditional paths are labeled separately below; no populated-fixture parity test or guard-bypass run was performed for this inventory. Native bodies and NAPI/adapters were inspected, but a located implementation is not a runtime parity proof. Future migration must test each claimed equivalence and fail closed where coverage remains unknown.

The broad SQL-token matcher was used only to locate code. Shared variable names produced false candidates, so classification does not use similarity as equivalence proof. `native-map.json` is a public-function locator, not proof of absence. Strong missing-domain findings below additionally trace actual stored record shapes or intentional native absence.

## Why the normal CLI falls back

1. `readSoakCounters` (`src/core/persistence/soak-counters.ts:87–107`, SQL at :90) reads the first JSON checkpoint record for seven UTC-day fingerprints via `executeRaw`.
2. Rust's unserved-member dispatch (`src/core/rust-engine.ts:875–913`) rejects `executeRaw` with `engine_capability_missing`, reason `raw_sql`.
3. Registry dispatch catches deadlines but rethrows other exceptions (`src/commands/doctor/registry.ts:597–599`). `sync_soak_counters` therefore aborts the DB-backed run.
4. CLI `src/cli/commands/doctor.ts:115–149` catches both connection and doctor-run exceptions, logs the filesystem fallback, then invokes doctor without an engine (the deadline path has analogous behavior).
5. Current offline reporting correctly says **Connected (Rust engine); database checks did not run**, with `engine_db_checks` warning/readiness unknown (`checks/db-connection.ts:220–232`). This is not a broken connection or a request for db-repair.

Recorded whole CLI observations: Rust init returned 0; Rust doctor returned **1 / 28 checks** on both supplied runs. PGLite init returned 0; PGLite doctor returned **0 / 314 checks**. A baseline Rust init had only a short no-op-looking output, so a separate newly isolated init was also recorded (return 0, 7,933 stdout bytes); do not confuse the baseline with the fresh run. Output byte counts differ with generated timestamps and other environment state; no byte-for-byte parity claim is made.

## Registry tiers and refusal accounting

`entryRunsAt` (`src/commands/doctor/budget.ts:141–146`) includes ops in quick, all non-deep in standard, and every tier in deep. Connection-lane selection is separate. Thus the table is by **entry declaration**, not four disjoint CLI runs. The three quick refusals and eight ops refusals also affect a standard run when reached.

| Declared tier | Entries independently invoked | Entries with proxy refusals |
|---|---:|---:|
| standard | 178 | 106 |
| ops | 9 | 8 |
| quick | 4 | 3 |
| deep | 1 | 0 |
| Total | 192 | 117 |

The deep entry is `managed_sync_convergence`; it had no observed refusal on this isolated state. That is **not** a populated deep-tier health certification. Quick entries: `stub_guard_24h`, `schema_version`, `queue_health` refuse; `partial_embedding` does not.

| Intercepted member | Events | Meaning |
|---|---:|---|
| `executeRaw` | 207 | Raw SQL unsupported; many reads have existing typed/native equivalents. |
| `listIdentityDecisions` | 2 | Member is registered with capability `pages`, but lacks a served adapter, despite existing native/NAPI implementation. |
| `transaction` | 1 | Actual child failure is raw `SET LOCAL TimeZone = 'UTC'` in outside-fence acceptance; transaction itself is served. |
| Proxy total | 210 | 185 unique first application callsites. |
| Additional free-function guards | 3 | schema missing-tables, nested writer-version, synopsis-tier config. |
| Both evidence channels | 213 | Occurrences, not 213 independent checks or callsites. |

## Classification key and interpretation

- **A — existing served typed alternative.** Caller routing/projection/filter/sort is the primary missing layer. Every named A member was checked against the pinned `STORE_MEMBERS` exposure and admission sets. A does not promise that all downstream conditional reads in its entry are already served.
- **B — existing native/NAPI read, not served through BrainEngine.** Implement the typed contract, SQL-side delegation where needed, store adapter, registry/member metadata, row codecs, deadline coverage and explicit read admission. Native names in the table link to real implementations; shared SQL exports alone do not qualify.
- **C — composition with semantic caveats.** The primitives are real, but exact predicates, snapshot consistency, clocks, completeness, JSON/Unicode/order or scalability need proof; some compositions require exposing unserved primitives or a new bounded native aggregate.
- **D — missing capability/state or SQL-specific diagnostic semantics.** A real native equivalent or explicit product-level backend applicability contract is needed. This report does not propose successful empty arrays/zero counts, stubs, blanket skips or weaker guards.

Each event is assigned to its immediate failing callsite. An entry row lists the union of its callsite categories and links to all its IDs; it may also identify downstream work not reached in this run. Category/event counts: A **83 / 94**, B **68 / 79**, C **14 / 14**, D **20 / 23** (callsites/events). There are 74 distinct B candidate member names because several sites need more than one member and several reuse one.

## The 12 propagated blockers

All 12 escape with `engine_capability_missing / raw_sql`, not a native crash. Eleven are standard entries; `sync_soak_counters` is ops. Only `unscoped_multi_user_token` has an additional earlier **swallowed** proxy refusal (`brainServes`) before the uncaught token scan; the other 11 have one observed refusal each. Fixing the earliest attempted query can uncover more SQL in the same entry.

| Entry | Callsite IDs / first remedy | Full-entry caveats beyond that first barrier |
|---|---|---|
| `sync_soak_counters` | [20](#c020), A `readOpCheckpointRecords` | Preserve malformed first-record behavior and nonzero counters. Recording still calls raw SQL under a swallowed catch. |
| `legacy_job_authority` | [118](#c118), B `readLegacyJobAuthority` | Three authority queries plus two queued-spend queries; expose `readQueuedSpendRows`, keep TS authority parsing/paid-name aggregation. |
| `legacy_token_grant_shape` | [119](#c119), A token rows | Filter nonrevoked and restore ascending creation/id order; grant parser does not consume token hash. |
| `unscoped_multi_user_token` | [41](#c041), [121](#c121), A credential/member rows | Port clients too; deeper source/chat census, owner/stdio scopes, federation and readable-source diagnostics cannot be short-circuited by a default serves-one answer. |
| `git_convergence` | [129](#c129), A source roots | Additional owner worktree/binding/effect join and all-source mirror config read; catches currently hide those failures. |
| `checkout_lagging` | [129](#c129), same shared source-roots read | Preserve Git timeout/unknown semantics and source connector exclusions. |
| `foreign_writers` | [129](#c129), same shared source-roots read | Additional host/source binding roster and pending Git-effect path joins are raw and caught. |
| `memory_proposals_pending` | [130](#c130), D | No native proposal lifecycle/rows found. Pending owner count/oldest age cannot be fabricated from another domain. |
| `rules_regression` | [131](#c131), A source rows + countSourcePages | Both initial source roster and per-source live page count must be routed. Keep default-first ordering, archived/allowed-source semantics, explicit empty grants. |
| `auto_chronicle` | [133](#c133), B native ledger rollup | An additional duplicate-event census is **always** called after the settings branch; needs latest-decided ledger/event/hash semantics, not just four-rollup adapter. |
| `wakeshift` | [134](#c134), A disabled-branch count | Enabled branch needs native-only `readWakeDoctor`, live member routing, watch/cron/forget correctness. |
| `write_gate_hold_ambiguous` | [146](#c146), D | Stored native hold input/record/output lack page_id and page_candidates. Need real native state + seed/evolution + exact ascending filtered first50 and total. |

## Six returned-all-ok masking cases

These all contain captured capability refusals; `ok` does not mean that their DB evidence was read. Some non-DB portions of these entries really do succeed; only the affected diagnostic inference is suspect.

| Entry | Refusals | Recorded misleading/empty interpretation |
|---|---:|---|
| `skill_conformance` | 3 | Prefix/populated/all-page count failures are swallowed; `skill_preconditions` says the brain has no pages and two corpus-dependent skills stay idle. |
| `memorable_relay_health` | 2 | Usage/source roster failures disappear under off-by-default relay/writeback results. |
| `cross_modal_modality_backfill` | 1 | Says “modality column not present (pre-v0.27.1 brain); skipped”; this was a raw-SQL refusal, not evidence of old schema. |
| `unattended_maintenance` | 2 | Tombstone-candidate and brain-age failures leave “Free upkeep has not run ... Nothing deletes on its own.” |
| `image_assets` | 1 | Failed image census becomes “OCR not in use (or no images ingested with OCR opt-in)”. |
| `local_edit_adoptions` | 1 | Explicit “Could not read local edit adoptions (...)” is nonetheless status `ok`. |

The other **99 returned entries** contain at least one non-ok check. Do not call all 105 “health unknown”: some catches return generic warnings, some substitute empty/default values, and an entry may mix real successful checks with refused ones. Exact returned check names/statuses are listed for every entry below.

## Guard-only refusals: observed and latent

The full bounded source trace is `/var/tmp/c1/054/guard-only-notes.md`; important exclusions are summarized here so imported-but-unused helpers do not inflate the inventory.

| State | Entry / guard | Reachability and catch | Member classification |
|---|---|---|---|
| Observed, caught | `schema_version` → `schema_missing_tables`; `core/schema-missing-tables.ts:92`, direct `sqlEngineKind` | Version read succeeded and client not behind. Preceding schema-columns SQL has its own catch, so this still executes. `checks/schema-health.ts:271–272` returns warn/check_errored. Evidence entries line69. | D/C: current GRADUATION_INVENTORY engines are SQL-specific. `listCatalogRelations` returns real keyspaces, `hasTable` maps some domains, but that does not define the expected Rust record-schema inventory. Add true native integrity contract, not a list of invented SQL tables. |
| Observed, caught | `timeline_history` → nested wave `writer_version`; `checks/writer-version.ts:16`, `recentWriterVersions` guard | `graph-health.ts:312` calls `runWaveChecks({only:'wave'})`; guard is before local try. Outer `wave-checks.ts:504–507` returns warn, health unknown. Evidence entries line88. Later helper guard is never reached. | B: native `readWriterVersionCutoff` and `recentWriterVersions` in `persistence/writer_versions.rs:337/:347`, NAPI `families/journal.rs:1238/:1254`; neither served/admitted. Preserve cutoff, last7days, role/principal and retained-request semantics; native has no resident consumer rows. |
| Observed, caught | `search_mode` → `synopsis_tier_coverage`; `core/synopsis-sweep.ts:53`, `readSynopsisTierSources` guard | Guard precedes kill switch/config/embeddings-disabled checks. `checks/synopsis-coverage.ts:60–61` returns warn/check_errored; later hidden-by-policy read still runs. Evidence entries line188. | B/C: native `synopsis_tier.rs:39` and NAPI `families/synopsis_tier.rs:17` return sourceIds + trusted-frontmatter existence, unserved/unregistered. Served readDoctorSources('synopsis_ids') only answers source modes, not frontmatter. Native currently trusts frontmatter only on default source (no trust_frontmatter_overrides model). Enabled coverage + last-sweep queries are further work; countSynopsisTierPages is not the full coverage aggregate. |
| Conditional, not observed | `graph_signals_coverage` → embedding-width recipe; `checks/graph-embedding.ts:330`, `sqlEngineKind('doctor embedding check')` | Embeddings enabled, valid gateway dims, existing vector column, mismatched width. Runs while constructing diagnostic advice, not only --fix. Outer :346–348 catches warning. Supplied fixture has embeddings disabled. | C/D: width read already served; construct a real native remediation/invariant diagnostic, retain SQL-only recipe in SQL branch. |
| Latent behind earlier raw refusal | `malformed_path_pages` → stale atoms; `core/repair/stale-atoms.ts:81`, `listStaleAtoms` | Earlier extraction-sync aggregate :836 and optional unchanged-body probe must succeed; adjusted drift≥25 and >10% leads to countRetirableStaleAtoms at :922. Catch :941–942 warns/unknown. | B: native `page_ops/stale_atoms.rs:53`, NAPI `families/page_ops.rs:390`, unserved/unregistered. Keep source/rename/current-hash proof. |
| Latent behind earlier raw refusal | `orphaned_private_queue` → classifier; `core/minions/queue.ts:671`, `readPrivateQueueState` | Earlier raw cycle-lock read :475 masks it. Candidates require stale waiting jobs, no healthy active job, no possible live lock; max100 classified. Catch queue-jobs :638–645 warns “orphan detection is NOT covered”. | B: native `jobs/private_queues.rs:96`, NAPI `families/jobs/ops.rs:364`, unserved/unregistered. Preserve live-owner, lease, recently-touched classification, not a queue-depth-only approximation. |

**Correction from earlier working assumption:** writer_version being wave-only does **not** make it outside the 192-entry invocation: `timeline_history` nests wave dispatch. The third observed guard, synopsis config, was also absent from the 210 proxy events. Counts above distinguish 210 intercepted events from 213 observed refusal occurrences.

**Excluded after tracing callers:** readiness countWaitingJobs returns Rust's served listWaitingByQueue before its guard; loop-fact diagnostic calls unguarded `loopFactDrift`, not guarded loops_close retry; atom-retirement diagnostic builds its own aggregate, not guarded atoms-restore repair; extractor-fact diagnostic calls classification, not the guarded repair planner. Visibility/secret-span/private-label repair planners, effect workers/recovery, consumer lifecycle, moved-page repair, queue statistics/attachment administration, staging, schema sync/lint DB rules, page-window digests and search-only embedding-held guards are not invoked by the inspected read-only registry paths. Do not count them just because doctor imports a module or prints a repair command.

**RLS is a different failure:** `rls` and `rls_event_trigger` have zero proxy refusals. `checks/schema-health.ts:129/:348` calls global `db.getConnection()` on every non-PGLite engine; the isolated Rust harness has no global SQL connection, so db.ts:536–542 throws a regular connection error and generic catches warn. `checks/pglite-worker.ts:164–176` similarly attempts global SQL on non-PGLite engines and silently defaults bare-worker watchdog kills to zero. These are engine applicability/global-connection bugs, not extra capability-guard occurrences. Full doctor correctness should address them too, but they are outside the 117 proxy-refusing-entry count.

## Protected scopes and non-negotiable gaps

1. **First read fix:** use already served/admitted `readOpCheckpointRecords`; no new member, no native build, no member-access edit. Widen the reader's narrow `Pick<BrainEngine,'executeRaw'>` type appropriately without forcing unrelated best-effort writers/test doubles into fake methods.
2. **Native-only bridge work:** 68 B callsites name 74 distinct native candidates. None of those names is currently in READ/WRITE/SELF admission sets or STORE_MEMBERS; six are already registered as refusing members, 68 are not registered. Implementing normal typed adapters therefore requires protected `src/core/rust-engine/member-access.ts` READ additions as well as contracts/adapter/member/deadline registries. Do not rely on `StoreBrain`'s permissive string index to make a method a typed BrainEngine member, or smuggle reads into write/self-admission.
3. **Native state gap (strong proof):** `rust/crates/gbrain-store/src/trust/write_gate.rs:155–205` defines HoldRecord/to_row without page_id or page_candidates; HoldInput also lacks them. Existing `listWriteGateHoldRows` at :879 is newest-first, limited and cannot filter binding/candidate fields or produce the correct total. Full ambiguous/released/stranded checks require **rust/** changes plus compatibility/seed handling and a real diagnostic read.
4. **Intentionally absent native domain:** persistence_consumers is explicitly not stored (writer_versions.rs, housekeeping/worktree-admission and seed/not_copied). Native consumer-liveness diagnostic semantics need a decision backed by native evidence. Do not claim no consumers from an unsupported table read.
5. **Missing domain search:** no memory_proposals or model_batches/model_batch_items records/writers/read families found in both Rust source trees. These are stronger work items than “add wrapper around shared SQL”; proposals also block an uncaught standard entry. Supporting their actual workflows may be substantially larger than a diagnostic port.
6. **Outside-content acceptance:** `core/transcripts/fence-acceptance.ts:45+` opens a transaction, sets UTC, and hashes ordered fact/take/link canonical JSON after excluding projection/attribution/time fields. Acceptance binds page_id, fingerprint, nonempty content_hash and importer/legacy current-text provenance. Native `listOutsideContentFenceCounts` returns only source/slug/type/counts. It cannot preserve acceptance; add the real native evidence/hash read or prove a canonicalized composition. Dropping SET LOCAL alone simply exposes later raw SQL and does not fix the check.
7. **SQL-only diagnostic semantics:** extensions, pg_proc bodies/search_path/SECURITY DEFINER, RLS, named indexes/constraints, guarded-column metadata, encoding and planner analyze stats do not exist as SQL structures in Rust. Current typed listCatalogForeignKeys is itself an intentional named refusal, even though served; hasTable does not make SQL DDL health meaningful. Use explicit real native invariant diagnostics with approved applicability semantics, never blanket “healthy/N/A” based solely on engine kind.

## Size estimates and recommended boundary

Estimates are **changed/added physical source lines**, not runtime statement count, and exclude copying/moving unchanged SQL, generated manifests, builds, review and documentation. No implementation or parity test has been written, so these are planning ranges, not a quote or an approved budget. Existing read helpers/records keep bridges small; absent domain lifecycle semantics make the full range conditional.

| Scope | Production source estimate | Tests estimate | Protected/native scope | What it actually delivers |
|---|---:|---:|---|---|
| First uncaught barrier only: soak read | **8–15** | **100–200** | Neither protected path | Typed checkpoint read + row projection + reader typing. Does not port recording or make whole doctor complete. |
| Caller-only currently observed first reads in the 12 propagated entries, excluding B/D work | **150–350** | **400–900** | Neither, if only existing members used | Removes soak/token/source-roots/rules/disabled-wake first barriers. Explicitly NOT an all-12 repair: legacy jobs, proposals, chronicle, ambiguous holds and deeper conditional SQL remain. |
| All 12 propagated diagnostics, including reachable branch/deeper-read support | **1,500–4,000**, low confidence pending proposal/hold model design | **1,500–4,000** | **Both rust/ and member-access.ts** via ordinary typed design | Real diagnostic results, including pending proposals, full ambiguous-hold fields, duplicate chronicle events, enabled wake, managed Git/source/credential branches. Not all 105 swallowed entries. If proposal lifecycle parity must be created first, this range is insufficient; re-estimate after design. |
| Whole known doctor migration, including 117 refusing entries, observed guards, conditional read branches and nonproxy global-SQL correctness | **10,000–25,000**, directional only; no reliable upper cap until domain/applicability decisions | **10,000–30,000** | **Both**, plus typed/deadline/engine contracts | Honest native/SQL diagnostic parity across empty and populated fixtures. Not achievable by porting 185 first reads alone. Creating all absent proposal/batch/consumer workflow domains may exceed this envelope. |

Grounding for the full range: approximately 83 existing-member sites need caller routing/projection (roughly 0.7–1.5K lines including shared helpers), 74 native-only candidate bridges/contracts/row codecs/deadline and admission registration plus callers (roughly 1.5–3K), 14 composition sites and obscured follow-on diagnostic reads (roughly 1.5–3K), and true missing state/aggregate/native-invariant work (roughly 6–17K conditional on design). Overlap and rounding produce the 10–25K planning range. This is a **scope warning above the prior approximately 5K stop threshold**, not permission to implement it.

Smallest repair acceptance: write a strict failing test first, preserve exact SQL statement/parameter bytes on PGLite/Postgres, and verify nonempty multi-day counters, expired/out-of-window fingerprints, unrelated op/source state, malformed/null first records, and nonzero intervention/content-decision totals. Prove native checkpoint read is really called and `executeRaw` is not called on Rust. Run named PGLite+Rust, PG17+Rust and PG16+Rust arms as required by the owner. A whole-CLI test should assert the original soak frame no longer aborts, while honestly recording any next blocker; it must not demand a green full doctor by swallowing the next error.

All larger slices require their own approved scope and test-first plan. Preserve every original SQL-engine literal byte-for-byte by branching **only for lacksRawSql** before the existing statement; where a shared helper differs (for example doctor-sources adds COLLATE "C"), do not route SQL engines to it as a convenience. Preserve explicit empty source grants, archived/current-incarnation distinctions, raw versus readable/unsealed row scope, database clock/deadline semantics, and fail-closed trust/privacy/completeness checks. JS Date millisecond truncation and byte/locale sort differ from SQL timestamp precision/collation; test them before promising exact ordering.

## Hypotheses evaluated

| Hypothesis | Verdict and evidence |
|---|---|
| Rust failed to open/connect | Rejected: successful isolated init/connection; uncaught frame is readSoakCounters; current fallback reports connected-but-unchecked. |
| Every refusal requires new native code | Rejected: 83 A sites and 68 B sites have existing served/native reads. Missing native model gaps still remain. |
| A shared SQL helper export means a live typed Rust method | Rejected: exposure/admission metadata and adapter bodies distinguish helper exports from served calls. |
| Async-wrapping synchronous methods fabricated the inventory | Rejected for observed events: sync-preserving repeat matches all 210 payloads/order/counts except stacks and preserves 12 propagated errors. |
| Proxy events exhaust observed refusals | Rejected: three named guards are in returned checks outside engine-method interception. |
| Wave-only writer_version cannot run in registry inventory | Rejected/corrected: timeline_history explicitly calls wave-only dispatch; recorded nested writer warning. |
| All imported guarded helper functions are diagnostic dependencies | Rejected: traced repair planners/lifecycle/write/admin paths are not called by these checks; exclusions above. |
| Stale-atom/private-queue guard errors are already among observed failures | Rejected: both are masked by earlier raw reads in current Rust flow; retained as latent migration dependencies. |
| Embedding mismatch guard is --fix only | Rejected: diagnostic recipe construction reaches it read-only on mismatch; not observed with disabled embeddings. |
| RLS warnings are hidden capability guards | Rejected: global db.getConnection produces regular missing-connection errors; zero intercepted refusals. |
| Transaction support is missing | Rejected: supported transaction body rejects at nested raw SET LOCAL; top-level proxy attributes rejection to transaction. |
| Tiny soak read completes doctor | Rejected: 11 more propagated entries, 105 caught-refusal entries, guards and conditional downstream reads remain. |
| listWriteGateHoldRows solves ambiguous holds | Rejected: stored fields are missing and newest-first LIMIT does not preserve ascending filtered full-total semantics. |
| listOutsideContentFenceCounts solves outside-fence acceptance | Rejected: misses canonical row fingerprint, content hash and importer/provenance evidence. |
| Active credentials require exposing native-only SELECT* readers | Refined: existing served token/client rows retain all consumed grant/diagnostic fields; filter/sort composes current checks. Token hash is omitted but unused by grant parsing; optional native exact-row route remains B. |
| countZeroWeightWithTakes covers only half of salience query | Rejected: native returns both zero-with-takes and nonzero-weight counts, including deleted pages. |
| entityGraphCoverage substitutes for either entity gate | Rejected: served countEntityPages matches the different first-gate filters; coverage's fixture/template/quarantine eligibility differs. |

## Exhaustive entry and callsite maps

The following generated sections cover **exactly the 117 refusing entry names and 185 callsite IDs**, with all **210 events** accounted for. Entry rows show returned check names/statuses, category unions and every linked callsite. Per-callsite alternatives carry verified adapter/native/NAPI locations plus semantic caveats. These rows are an inventory, not an implementation approval or a claim that unobserved populated branches are already correct.
