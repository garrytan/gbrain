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

### All 117 refusing registry entries

“Returned” means no refusal escaped the entry; it does not assert every inner refusal was harmless. Statuses are copied from the supplied outcome, not recomputed health. `+guard` is separate from the proxy event count.

| # | Registry entry | Tier | Proxy events / extra guard | Boundary | Categories / callsites | Exact returned check statuses |
|---:|---|---|---:|---|---|---|
| 1 | `retrieval_reflex_health` | standard | 1 | Returned / swallowed | B: [001](#c001) | `retrieval_reflex_health`:warn; `volunteer_channels`:ok; `memory_verbs_usage`:ok |
| 2 | `skill_conformance` | standard | 3 | Returned, all-ok mask | A/B: [002](#c002), [003](#c003), [004](#c004) | `skill_conformance`:ok; `skill_brain_first`:ok; `skills_manifest_integrity`:ok; `skill_currency`:ok; `skill_preconditions`:ok |
| 3 | `memorable_relay_health` | standard | 2 | Returned, all-ok mask | A/B: [005](#c005), [006](#c006) | `memorable_relay_health`:ok; `memory_writeback`:ok |
| 4 | `connectors` | standard | 2 | Returned / swallowed | B: [007](#c007), [008](#c008) | `connectors`:ok; `dream_paid_loop`:warn |
| 5 | `stub_guard_24h` | quick | 2 | Returned / swallowed | A/C: [009](#c009), [010](#c010) | `sync_failures`:warn |
| 6 | `malformed_path_pages` | standard | 3 | Returned / swallowed | B/C: [011](#c011), [012](#c012), [013](#c013) | `nightly_quality_probe_health`:ok; `extract_health`:warn; `conversation_facts_backlog`:ok; `extract_atoms_backlog`:ok; `atom_provenance_drift`:warn; `conversation_format_coverage`:ok; `progressive_batch_audit_health`:ok; `conversation_parser_probe_health`:ok |
| 7 | `persistence_capacity` | ops | 1 | Returned / swallowed | A: [014](#c014) | `persistence_capacity`:warn |
| 8 | `persistence_terminal_failures` | ops | 1 | Returned / swallowed | A: [015](#c015) | `persistence_terminal_failures`:warn |
| 9 | `managed_sync_not_moving` | ops | 1 | Returned / swallowed | B: [016](#c016) | `managed_sync_not_moving`:warn |
| 10 | `managed_sync_blocked` | standard | 1 | Returned / swallowed | C: [017](#c017) | `managed_sync_blocked`:warn |
| 11 | `sync_admission_restricted` | ops | 1 | Returned / swallowed | A: [018](#c018) | `sync_admission_restricted`:warn |
| 12 | `persistence_compaction` | ops | 1 | Returned / swallowed | D: [019](#c019) | `persistence_compaction`:warn |
| 13 | `sync_soak_counters` | ops | 1 | Propagated | A: [020](#c020) | — (entry throws) |
| 14 | `serve_build_drift` | ops | 1 | Returned / swallowed | D: [021](#c021) | `serve_build_drift`:warn |
| 15 | `schema_pack_consistency` | ops | 1 | Returned / swallowed | B: [022](#c022) | `schema_pack_consistency`:warn |
| 16 | `links_extraction_lag` | standard | 2 | Returned / swallowed | A: [023](#c023), [024](#c024) | `links_extraction_lag`:warn |
| 17 | `pgvector` | standard | 9 | Returned / swallowed | B/D: [025](#c025), [026](#c026), [027](#c027), [028](#c028), [029](#c029), [030](#c030), [031](#c031), [032](#c032), [033](#c033) | `pgvector`:warn; `pages_upsert_arbiter`:warn; `text_projection_readiness`:warn; `persistence_counter_drift`:warn; `parked_effects`:warn; `worktree_refresh_stuck`:warn; `managed_guard_schema_drift`:warn; `publication_refusals`:warn; `links_link_source_check`:warn |
| 18 | `derived_visibility` | standard | 1 | Returned / swallowed | A: [034](#c034) | `derived_visibility`:warn |
| 19 | `git_index_lag` | standard | 1 | Returned / swallowed | A: [035](#c035) | `git_index_lag`:warn |
| 20 | `db_ahead_of_git` | standard | 1 | Returned / swallowed | A: [036](#c036) | `db_ahead_of_git`:warn |
| 21 | `strict_facts_outside_git` | standard | 1 | Returned / swallowed | A: [037](#c037) | `strict_facts_outside_git`:warn |
| 22 | `owner_host_stale` | standard | 1 | Returned / swallowed | C: [038](#c038) | `owner_host_stale`:warn |
| 23 | `access_policy_pending` | standard | 2 | Returned / swallowed | A/B: [039](#c039), [040](#c040) | `access_policy_pending`:warn; `access_policy_widening_held`:warn; `access_policy_invalid`:warn; `access_policy_store_mismatch`:warn |
| 24 | `unlabeled_people_folders` | standard | 1 | Returned / swallowed | A: [041](#c041) | `unlabeled_people_folders`:warn |
| 25 | `open_shared_pages` | standard | 1 | Returned / swallowed | A: [041](#c041) | `open_shared_pages`:warn |
| 26 | `access_raw_only_rules` | standard | 2 | Returned / swallowed | A: [042](#c042), [043](#c043) | `access_raw_only_rules`:warn; `access_audience_members`:warn; `access_members_read_lineage`:ok |
| 27 | `access_labelled_only_members` | standard | 1 | Returned / swallowed | A: [044](#c044) | `access_labelled_only_members`:warn |
| 28 | `access_pages_read_by_nobody` | standard | 1 | Returned / swallowed | C: [045](#c045) | `access_pages_read_by_nobody`:warn |
| 29 | `access_shared_source_unread` | standard | 2 | Returned / swallowed | A: [041](#c041), [046](#c046) | `access_shared_source_unread`:warn; `access_disabled_member_credentials`:warn |
| 30 | `attest_read_shared_scope` | standard | 1 | Returned / swallowed | B: [047](#c047) | `attest_read_shared_scope`:warn |
| 31 | `guest_source` | standard | 1 | Returned / swallowed | C: [048](#c048) | `guest_source`:warn |
| 32 | `function_search_path` | standard | 1 | Returned / swallowed | D: [049](#c049) | `function_search_path`:warn |
| 33 | `guard_ledger_checks` | standard | 1 | Returned / swallowed | D: [050](#c050) | `guard_ledger_checks`:warn |
| 34 | `database_encoding` | standard | 1 | Returned / swallowed | D: [051](#c051) | `database_encoding`:warn |
| 35 | `schema_version` | quick | 1 +1 guard | Returned / swallowed | C: [052](#c052) | `schema_version`:ok; `schema_columns`:warn; `schema_missing_tables`:warn |
| 36 | `schema_function_bodies` | standard | 1 | Returned / swallowed | D: [053](#c053) | `schema_function_bodies`:warn |
| 37 | `embedding_column_registry` | standard | 1 | Returned / swallowed | A: [054](#c054) | `embedding_column_registry`:warn |
| 38 | `embedding_identity_unqualified` | standard | 1 | Returned / swallowed | A: [055](#c055) | `embedding_identity_unqualified`:warn |
| 39 | `graph_coverage` | standard | 2 | Returned / swallowed | A: [056](#c056), [057](#c057) | `graph_coverage`:warn; `brain_score`:ok |
| 40 | `orphan_ratio` | standard | 2 | Returned / swallowed | A: [056](#c056), [058](#c058) | `orphan_ratio`:warn |
| 41 | `stale_mentions` | standard | 3 | Returned / swallowed | A/B: [059](#c059), [060](#c060), [061](#c061) | `stale_mentions`:warn; `timeline_orphans`:warn; `slug_collisions`:warn |
| 42 | `segmented_tiling` | standard | 1 | Returned / swallowed | B: [062](#c062) | `segmented_tiling`:warn |
| 43 | `timeline_history` | standard | 34 +1 guard | Returned / swallowed | A/B/D: [063](#c063), [064](#c064), [065](#c065), [066](#c066), [067](#c067), [068](#c068), [069](#c069), [070](#c070), [071](#c071), [072](#c072), [073](#c073), [074](#c074), [075](#c075), [076](#c076), [077](#c077), [078](#c078), [079](#c079), [080](#c080), [081](#c081), [082](#c082), [083](#c083), [084](#c084), [085](#c085), [086](#c086), [087](#c087), [088](#c088), [089](#c089), [090](#c090), [091](#c091), [092](#c092), [093](#c093), [094](#c094) | `timeline_history`:warn; `privacy_label_ignored`:warn; `safe_index_pending`:warn; `credential_projection_pending`:warn; `connector_checkpoints`:warn; `persistence_request_indexes`:warn; `persistence_request_growth`:warn; `persistence_write_stall`:warn; `lost_caller_writes`:warn; `persistence_session_timeouts`:ok; `connector_held_items`:warn; `git_held_files`:warn; `frontmatter_hook`:warn; `url_source_origin`:ok; `orphan_persistence_bindings`:warn; `foreign_ownership_marker`:warn; `coordination_lock_location`:warn; `unbound_source`:warn; `dream_write_deferred`:ok; `embedding_restamp_stalled`:ok; `writer_version`:warn; `segmented_storage`:ok; `self_capture`:ok; `vector_plan`:ok; `keyword_plan`:ok; `stale_embedding_effects`:warn; `google_file_modes`:ok; `google_calendar_readable`:warn; `google_api_access`:warn; `atom_retirements_restorable`:warn; `atom_fence_rows`:ok; `generation_retirements`:warn; `generation_held`:warn; `generation_pending`:warn; `extractor_facts_expired`:warn; `unwithdrawn_facts`:warn; `purged_page_facts`:ok; `conversation_label_facts`:warn; `conversation_outcomes_stale`:warn; `captured_facts_active`:warn; `agent_session_facts`:warn; `facts_redaction_marker`:warn; `fact_bulk_dates`:ok; `loop_facts_drift`:warn; `people_promotions_pending`:ok; `ontology_facts_fenced`:warn; `stale_frontmatter_keys`:warn; `maintenance_write_drift`:warn |
| 44 | `jsonb_integrity` | standard | 14 | Returned / swallowed | A/B/C: [095](#c095), [096](#c096), [097](#c097), [098](#c098), [099](#c099) | `jsonb_integrity`:warn; `takes_weight_grid`:warn; `child_table_orphans`:warn; `raw_provenance`:warn; `source_config_shape`:warn |
| 45 | `cross_modal_modality_backfill` | standard | 1 | Returned, all-ok mask | A: [100](#c100) | `cross_modal_modality_backfill`:ok; `unified_multimodal_coverage`:ok |
| 46 | `markdown_body_completeness` | standard | 1 | Returned / swallowed | B: [101](#c101) | `markdown_body_completeness`:warn |
| 47 | `oversized_pages` | standard | 2 | Returned / swallowed | B: [102](#c102), [103](#c103) | `oversized_pages`:warn; `scraper_junk_pages`:warn; `content_sanity_audit_recent`:ok |
| 48 | `quarantined_pages` | standard | 3 | Returned / swallowed | B: [104](#c104), [105](#c105), [106](#c106) | `quarantined_pages`:warn; `flagged_pages`:warn; `unverified_extractions`:warn |
| 49 | `facts_extraction_health` | standard | 1 | Returned / swallowed | B: [107](#c107) | `facts_extraction_health`:warn |
| 50 | `effective_date_health` | standard | 1 | Returned / swallowed | B: [108](#c108) | `effective_date_health`:warn |
| 51 | `salience_health` | standard | 1 | Returned / swallowed | A: [109](#c109) | `salience_health`:warn |
| 52 | `queue_health` | quick | 1 | Returned / swallowed | A: [110](#c110) | `queue_health`:ok; `subagent_capability`:ok; `facts_health`:warn |
| 53 | `global_maintenance_timeouts` | standard | 1 | Returned / swallowed | B: [111](#c111) | `global_maintenance_timeouts`:warn |
| 54 | `global_maintenance_stalled` | standard | 1 | Returned / swallowed | B: [112](#c112) | `global_maintenance_stalled`:warn |
| 55 | `unattended_maintenance` | standard | 2 | Returned, all-ok mask | B/C: [113](#c113), [114](#c114) | `unattended_maintenance`:ok |
| 56 | `transcript_archive_freshness` | standard | 3 | Returned / swallowed | A/B: [005](#c005), [115](#c115) | `transcript_archive_freshness`:warn |
| 57 | `embed_backfill_stalled` | standard | 1 | Returned / swallowed | B: [116](#c116) | `embed_backfill_stalled`:warn |
| 58 | `connector_account_mismatch` | standard | 1 | Returned / swallowed | A: [117](#c117) | `connector_account_mismatch`:warn |
| 59 | `legacy_job_authority` | standard | 1 | Propagated | B: [118](#c118) | — (entry throws) |
| 60 | `legacy_token_grant_shape` | standard | 1 | Propagated | A: [119](#c119) | — (entry throws) |
| 61 | `grant_new_ops_available` | standard | 1 | Returned / swallowed | A: [120](#c120) | `grant_new_ops_available`:warn |
| 62 | `unscoped_multi_user_token` | standard | 2 | Propagated; 1 earlier swallowed | A: [041](#c041), [121](#c121) | — (entry throws) |
| 63 | `image_assets` | standard | 1 | Returned, all-ok mask | B: [122](#c122) | `ocr_health`:ok |
| 64 | `image_embedding_coverage` | standard | 1 | Returned / swallowed | B: [123](#c123) | `image_embedding_coverage`:warn |
| 65 | `sync_freshness` | standard | 5 | Returned / swallowed | A/B/C: [124](#c124), [125](#c125), [126](#c126), [127](#c127), [128](#c128) | `sync_freshness`:ok; `backup_coverage`:ok; `sync_consolidation`:warn; `cycle_freshness`:ok; `content_hash_duplicates`:warn; `code_chunk_metadata`:warn; `undeclared_db_only_pages`:warn; `db_only_collector_collision`:ok |
| 66 | `git_convergence` | standard | 1 | Propagated | A: [129](#c129) | — (entry throws) |
| 67 | `checkout_lagging` | standard | 1 | Propagated | A: [129](#c129) | — (entry throws) |
| 68 | `foreign_writers` | standard | 1 | Propagated | A: [129](#c129) | — (entry throws) |
| 69 | `memory_proposals_pending` | standard | 1 | Propagated | D: [130](#c130) | — (entry throws) |
| 70 | `rules_regression` | standard | 1 | Propagated | A: [131](#c131) | — (entry throws) |
| 71 | `unlinked_facts` | standard | 1 | Returned / swallowed | A: [132](#c132) | `unlinked_facts`:warn |
| 72 | `auto_chronicle` | standard | 1 | Propagated | B: [133](#c133) | — (entry throws) |
| 73 | `wakeshift` | standard | 1 | Propagated | A: [134](#c134) | — (entry throws) |
| 74 | `planner_stats_stale` | standard | 1 | Returned / swallowed | D: [135](#c135) | `planner_stats_stale`:warn |
| 75 | `retrieval_feedback_health` | standard | 1 | Returned / swallowed | A: [136](#c136) | `retrieval_feedback_health`:warn |
| 76 | `transcript_secret_exposure` | standard | 1 | Returned / swallowed | B: [137](#c137) | `transcript_secret_exposure`:warn |
| 77 | `revision_backfill` | standard | 1 | Returned / swallowed | C: [138](#c138) | `revision_backfill`:warn |
| 78 | `trust_tiers` | standard | 1 | Returned / swallowed | B: [139](#c139) | `trust_tiers`:warn |
| 79 | `provenance_stamp_drift` | standard | 1 | Returned / swallowed | A: [140](#c140) | `provenance_stamp_drift`:warn |
| 80 | `trust_scan` | standard | 3 | Returned / swallowed | A/B: [141](#c141), [142](#c142), [143](#c143) | `trust_scan`:warn |
| 81 | `trust_sources_unclaimed` | standard | 1 | Returned / swallowed | A: [144](#c144) | `trust_sources_unclaimed`:warn |
| 82 | `trust_release_unpreviewed_fields` | standard | 1 | Returned / swallowed | D: [145](#c145) | `trust_release_unpreviewed_fields`:warn |
| 83 | `write_gate_hold_ambiguous` | standard | 1 | Propagated | D: [146](#c146) | — (entry throws) |
| 84 | `write_gate_holds_stranded` | standard | 1 | Returned / swallowed | D: [147](#c147) | `write_gate_holds_stranded`:warn |
| 85 | `core_memory` | standard | 1 | Returned / swallowed | B: [148](#c148) | `core_memory`:warn |
| 86 | `two_consumers_on_host` | standard | 3 | Returned / swallowed | B/D: [021](#c021), [149](#c149) | `two_consumers_on_host`:warn; `consumers_without_heartbeat`:warn; `host_identity_mismatch`:warn |
| 87 | `runtime_build_skew` | standard | 1 | Returned / swallowed | D: [021](#c021) | `runtime_build_skew`:warn |
| 88 | `extract_atoms_held_failed` | standard | 1 | Returned / swallowed | C: [150](#c150) | `extract_atoms_held_failed`:warn |
| 89 | `model_batches_stuck` | standard | 1 | Returned / swallowed | D: [151](#c151) | `model_batches_stuck`:warn |
| 90 | `extraction_input_truncated` | standard | 2 | Returned / swallowed | B: [152](#c152), [153](#c153) | `conversation_detection_ambiguous`:warn; `extraction_input_truncated`:warn |
| 91 | `derivation_unpriced_model` | standard | 1 | Returned / swallowed | B: [154](#c154) | `derivation_unpriced_model`:warn |
| 92 | `ghost_pages` | standard | 1 | Returned / swallowed | A: [155](#c155) | `ghost_pages`:warn |
| 93 | `origin_twins` | standard | 1 | Returned / swallowed | D: [156](#c156) | `origin_twins`:warn |
| 94 | `slug_path_mismatch` | standard | 1 | Returned / swallowed | B: [157](#c157) | `slug_path_mismatch`:warn |
| 95 | `rename_identity_downgrades` | standard | 1 | Returned / swallowed | B: [158](#c158) | `rename_identity_downgrades`:warn |
| 96 | `legacy_slug_spellings` | standard | 1 | Returned / swallowed | D: [159](#c159) | `legacy_slug_spellings`:warn |
| 97 | `purge_parked_pages` | standard | 1 | Returned / swallowed | C: [160](#c160) | `purge_parked_pages`:warn |
| 98 | `derived_origin_parked` | standard | 1 | Returned / swallowed | A: [161](#c161) | `derived_origin_parked`:warn |
| 99 | `purge_mirror` | standard | 1 | Returned / swallowed | B: [162](#c162) | `purge_mirror`:warn |
| 100 | `derivation_purge_sweeps` | standard | 1 | Returned / swallowed | C: [163](#c163) | `derivation_purge_sweeps`:warn |
| 101 | `missing_recorded_files` | standard | 1 | Returned / swallowed | A: [164](#c164) | `missing_recorded_files`:warn |
| 102 | `sync_overwritten_db_edits` | standard | 1 | Returned / swallowed | A: [165](#c165) | `sync_overwritten_db_edits`:warn |
| 103 | `sync_rows_behind_checkpoint` | standard | 1 | Returned / swallowed | A: [166](#c166) | `sync_rows_behind_checkpoint`:warn |
| 104 | `person_title_duplicates` | standard | 1 | Returned / swallowed | A: [167](#c167) | `person_title_duplicates`:warn |
| 105 | `entity_duplicates` | standard | 1 | Returned / swallowed | B: [168](#c168) | `entity_duplicates`:warn |
| 106 | `dedupe_auto_links` | standard | 1 | Returned / swallowed | B: [169](#c169) | `dedupe_auto_links`:warn |
| 107 | `local_edit_adoptions` | standard | 1 | Returned, all-ok mask | B: [170](#c170) | `local_edit_adoptions`:ok |
| 108 | `outside_content_fences` | standard | 1 | Returned / swallowed | D: [171](#c171) | `outside_content_fences`:warn |
| 109 | `mcp_request_log_retention` | standard | 1 | Returned / swallowed | B: [172](#c172) | `mcp_request_log_retention`:warn |
| 110 | `storage_manifest` | standard | 1 | Returned / swallowed | A: [173](#c173) | `storage_manifest`:warn |
| 111 | `facts_undated_lines` | standard | 1 | Returned / swallowed | B: [174](#c174) | `facts_undated_lines`:warn |
| 112 | `secret_store` | standard | 3 | Returned / swallowed | B: [175](#c175), [176](#c176), [177](#c177) | `secret_store`:warn |
| 113 | `owner_identity` | standard | 1 | Returned / swallowed | A: [115](#c115) | `owner_identity`:warn |
| 114 | `fence_integrity` | standard | 1 | Returned / swallowed | A: [178](#c178) | `fence_integrity`:warn |
| 115 | `search_mode` | standard | 1 +1 guard | Returned / swallowed | B: [179](#c179) | `search_mode`:ok; `synopsis_tier_coverage`:warn; `hidden_by_search_policy`:warn; `eval_drift`:ok; `reranker_health`:ok; `batch_retry_health`:ok |
| 116 | `orphaned_private_queue` | standard | 1 | Returned / swallowed | A: [180](#c180) | `orphaned_private_queue`:warn; `autopilot_fanout_concurrency`:ok |
| 117 | `graph_signals_coverage` | standard | 7 | Returned / swallowed | A/B: [056](#c056), [181](#c181), [182](#c182), [183](#c183), [184](#c184), [185](#c185) | `graph_signals_coverage`:ok; `junk_entity_hubs`:warn; `brainstorm_health`:warn; `link_resolution_opportunity`:ok; `embedding_width_consistency`:ok; `facts_embedding_width_consistency`:ok; `source_routing_health`:warn; `oauth_confidential_client_health`:warn; `oauth_client_scope_health`:warn; `autopilot_lock_scope`:ok; `stale_locks`:ok; `cycle_phase_scope`:ok; `embed_staleness`:ok; `entity_link_coverage`:warn; `timeline_coverage`:warn; `takes_count`:ok; `pack_upgrade_available`:ok; `type_proliferation`:ok; `dangling_aliases`:ok |

### All 185 first application callsites

Each numbered block is one stable first application stack location, not one unique SQL text. Multiple SQL variants/child tables may share a location; event count and statement digest(s) preserve that distinction. The captured SQL itself remains in the authoritative JSONL. Digest is SHA-256 of UTF-8 statement text, with no parameter values; no query is run here.

<a id="c001"></a>
#### 001 — B: `listVolunteerChannels`

- Failing source: [src/commands/doctor/checks/core-health.ts:326](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/core-health.ts#L326).
- Entry/entries: `retrieval_reflex_health`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native 7-day volunteer channel aggregate; expose typed read and keep channel ordering/time codecs.
- `listVolunteerChannels`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/volunteer_events.rs:154](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/volunteer_events.rs#L154); NAPI [rust/crates/gbrain-napi/src/families/volunteer_events.rs:29](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/volunteer_events.rs#L29).
- Captured statement/member fingerprint(s): `9feaaed49c83b95766dfccfb98c84fd5dfe0851e57f0dd6dc73198ff9f53c8b2` ×1.

<a id="c002"></a>
#### 002 — B: `countPagesBySlugPrefix`

- Failing source: [src/commands/doctor/skill-checks.ts:280](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/skill-checks.ts#L280).
- Entry/entries: `skill_conformance`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native prefix count includes soft-deleted pages, as this SQL does; preserve escaping of %, _ and backslash.
- `countPagesBySlugPrefix`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:306](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L306); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:96](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L96).
- Captured statement/member fingerprint(s): `1e3ebb38193bf1d9379b5d553f334792e62b446a93c0c8c54bdfbe759d27a3d3` ×1.

<a id="c003"></a>
#### 003 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/skill-checks.ts:301](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/skill-checks.ts#L301).
- Entry/entries: `skill_conformance`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use ids_with_live_pages; this is populated-source existence, not every registered source.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `400ba1bb1420d4361ea9ba47a88524edd5b563034850201c5934ba7ad0f165f3` ×1.

<a id="c004"></a>
#### 004 — B: `countPageRows`

- Failing source: [src/commands/doctor/skill-checks.ts:273](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/skill-checks.ts#L273).
- Entry/entries: `skill_conformance`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native all-page count, including deleted. getStats.page_count is not a proven substitute.
- `countPageRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:299](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L299); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:90](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L90).
- Captured statement/member fingerprint(s): `aa2ed1c9de488b9d8e00cd52d06549ecb488110a8f04a60c882f6ee8e57514b0` ×1.

<a id="c005"></a>
#### 005 — B: `readClientOpUsage`

- Failing source: [src/core/mcp-usage.ts:138](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/mcp-usage.ts#L138).
- Entry/entries: `memorable_relay_health`, `transcript_archive_freshness`; **3 event(s)**; intercepted `executeRaw` ×3.
- Mapping: Native grouped request-log rows; retain TS operation-name hygiene, rolling window, client aggregation and ordering.
- `readClientOpUsage`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/telemetry.rs:664](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/telemetry.rs#L664); NAPI [rust/crates/gbrain-napi/src/families/telemetry.rs:80](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/telemetry.rs#L80).
- Captured statement/member fingerprint(s): `b9e4061164a8abc31bf988fccc228e7e6bca250932695b937f3151c09f19caf7` ×3.

<a id="c006"></a>
#### 006 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/memory-writeback.ts:132](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/memory-writeback.ts#L132).
- Entry/entries: `memorable_relay_health`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use all_ids, including archived sources.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `81bb3f201ab5e73da8c9d195423abc8e892d442ae1af2024f5b8d1539707acfc` ×1.

<a id="c007"></a>
#### 007 — B: `readLatestConnectorReceipt`

- Failing source: [src/commands/doctor/checks/connectors.ts:101](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/connectors.ts#L101).
- Entry/entries: `connectors`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native connector-receipt maximum; preserve null/empty handling.
- `readLatestConnectorReceipt`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs:85](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs#L85); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_checkpoints.rs:37](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_checkpoints.rs#L37).
- Captured statement/member fingerprint(s): `033749618c3e18715b3bc202c3c8c0df61c33695d6b650b47c0b366d71c46a64` ×1.

<a id="c008"></a>
#### 008 — B: `countDeadDreamSubmissionRows`

- Failing source: [src/core/cycle/dream-breaker.ts:101](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/cycle/dream-breaker.ts#L101).
- Entry/entries: `connectors`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native job-check count; not listPersistentWriterContention.
- `countDeadDreamSubmissionRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/jobs/checks.rs:570](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/jobs/checks.rs#L570); NAPI [rust/crates/gbrain-napi/src/families/jobs/checks.rs:110](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/jobs/checks.rs#L110).
- Captured statement/member fingerprint(s): `f41c56cba3da2561dc8548c71495af155492a95b21f19fd5b5dba8ae7992181f` ×1.

<a id="c009"></a>
#### 009 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/sync-failures.ts:35](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/sync-failures.ts#L35).
- Entry/entries: `stub_guard_24h`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use local_path_state; preserve archived flag and path handling before durable failure reads.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `7ccb7089113ff7fbea9105b1f929d7b1acca800b2b93cbf238d199b54ec06d20` ×1.

<a id="c010"></a>
#### 010 — C: `listOpCheckpointRows`, `listSourceRecords`

- Failing source: [src/core/persistence/sync-drain.ts:1303](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/sync-drain.ts#L1303).
- Entry/entries: `stub_guard_24h`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Exact managed-sync backlog member absent; native checkpoint rows plus source incarnation join can implement it. Preserve missing-incarnation COALESCE and done text predicate; native primitives are not currently public BrainEngine members.
- `listOpCheckpointRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs:137](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs#L137); NAPI [rust/crates/gbrain-napi/src/families/op_checkpoint.rs:386](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/op_checkpoint.rs#L386).
- `listSourceRecords`: served; admission `READ`; adapter [src/core/rust-engine/store-members/cli-reads-import.ts:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/cli-reads-import.ts#L14).
- Captured statement/member fingerprint(s): `a762cfe900a6f56f67f750e39b1470133da50298caadbb13f9de22278b7946bd` ×1.

<a id="c011"></a>
#### 011 — B: `listBracketPathPages`

- Failing source: [src/commands/doctor/checks/local-audits.ts:150](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/local-audits.ts#L150).
- Entry/entries: `malformed_path_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native malformed bracket-path page scan; later file-plane checks remain unchanged.
- `listBracketPathPages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:410](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L410); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:145](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L145).
- Captured statement/member fingerprint(s): `075360ee0ff76bf740753c733b706ee2c7caaa63b68a74c1e260312b255e74e0` ×1.

<a id="c012"></a>
#### 012 — C: `listExtractRollupDays`, `readExtractKindRollup7d`

- Failing source: [src/commands/doctor/checks/extraction-sync.ts:1011](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-sync.ts#L1011).
- Entry/entries: `malformed_path_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native day rows exist; served kind rollup is not the all-kind GROUP BY this query asks for. Add exact all-kind aggregation, including real-number summation and day boundary.
- `listExtractRollupDays`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/extract_bookkeeping.rs:213](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/extract_bookkeeping.rs#L213); NAPI [rust/crates/gbrain-napi/src/families/extract_bookkeeping.rs:55](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/extract_bookkeeping.rs#L55).
- `readExtractKindRollup7d`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-derived.ts:43](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-derived.ts#L43).
- Captured statement/member fingerprint(s): `663f61fc78be4d752fa76df563fbbd7746b52228ec50328949b24bdaeb384d28` ×1.

<a id="c013"></a>
#### 013 — B: `readAtomProvenanceCounts`

- Failing source: [src/commands/doctor/checks/extraction-sync.ts:836](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-sync.ts#L836).
- Entry/entries: `malformed_path_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native full atom provenance counts; preserve existing diagnostics.
- `readAtomProvenanceCounts`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs:566](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs#L566); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs:40](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs#L40).
- Captured statement/member fingerprint(s): `11eab5653053fb2b5f325ee2eebf658d937b9f961c47b8dfe2261c090211fac9` ×1.

<a id="c014"></a>
#### 014 — A: `listCapacityCounters`

- Failing source: [src/commands/doctor/checks/persistence-capacity.ts:32](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/persistence-capacity.ts#L32).
- Entry/entries: `persistence_capacity`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Existing served capacity-counter read; normalize returned numeric/string values only, no new native member.
- `listCapacityCounters`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-persistence.ts:4](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-persistence.ts#L4).
- Captured statement/member fingerprint(s): `3ccaf82d09105b80038fc05348ac01c0cfdf73bfa309844ddde0024486562bfd` ×1.

<a id="c015"></a>
#### 015 — A: `getConfigValues`

- Failing source: [src/core/persistence/terminal-failures.ts:55](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/terminal-failures.ts#L55).
- Entry/entries: `persistence_terminal_failures`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Existing bulk config read; later terminal-failure census still needs its own typed routing.
- `getConfigValues`: served; admission `READ`; adapter [src/core/rust-engine/store-members/config.ts:20](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/config.ts#L20).
- Captured statement/member fingerprint(s): `2c5501f961506eb90dbb0f48ae56ffbfe36d5534a2977d12465179d04e1d808c` ×1.

<a id="c016"></a>
#### 016 — B: `movementBindingRows`, `sourceMovementRows`

- Failing source: [src/core/persistence/sync-movement.ts:141](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/sync-movement.ts#L141).
- Entry/entries: `managed_sync_not_moving`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native writer-status movement bindings include current incarnation and owner; expose typed surface under the shared helper names and route subsequent movement reads too.
- `movementBindingRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/writer_status_queue.rs:644](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/writer_status_queue.rs#L644); NAPI [rust/crates/gbrain-napi/src/families/writer_status.rs:89](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/writer_status.rs#L89).
- `sourceMovementRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/writer_status_queue.rs:649](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/writer_status_queue.rs#L649); NAPI [rust/crates/gbrain-napi/src/families/writer_status.rs:99](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/writer_status.rs#L99).
- Captured statement/member fingerprint(s): `e74b5e6002121cf09955c1f5a79eb08b54051c5c32816bf769553b8bc8ba44d0` ×1.

<a id="c017"></a>
#### 017 — C: `listOpCheckpointRows`

- Failing source: [src/core/persistence/sync-blocked.ts:32](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/sync-blocked.ts#L32).
- Entry/entries: `managed_sync_blocked`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No served unfinished-managed-sync cursor member. Compose native checkpoint rows by op/fingerprint and compare failure/update stamps, preserving NULL and done semantics; downstream held receipts also need mapping.
- `listOpCheckpointRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs:137](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs#L137); NAPI [rust/crates/gbrain-napi/src/families/op_checkpoint.rs:386](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/op_checkpoint.rs#L386).
- Captured statement/member fingerprint(s): `557c08d868c4e46dd926faf852c095f3414852c153dacd7b52e973ba966d0d64` ×1.

<a id="c018"></a>
#### 018 — A: `readSyncAdmissionSettingRow`

- Failing source: [src/core/persistence/sync-admission.ts:84](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/sync-admission.ts#L84).
- Entry/entries: `sync_admission_restricted`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served read combines config and checkpoint first-record fields; preserve scalar-to-text normalization.
- `readSyncAdmissionSettingRow`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-checkpoints.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-checkpoints.ts#L21).
- Captured statement/member fingerprint(s): `a36115de9c7d1bea150a534675062076283e0d1b74da3fd7351ce7a75fbe7a34` ×1.

<a id="c019"></a>
#### 019 — D: `consumer rows`

- Failing source: [src/commands/doctor/checks/persistence-compaction.ts:24](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/persistence-compaction.ts#L24).
- Entry/entries: `persistence_compaction`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native Rust intentionally stores no persistence_consumers (seed/not_copied.rs; housekeeping.rs). A matching consumer-liveness census is missing. Define a real native liveness diagnostic/domain contract; do not invent zero live hosts.
- Captured statement/member fingerprint(s): `ed0c545e0a52189d635da1059402fbbeca01267de4cd738d725d9d1245447578` ×1.

<a id="c020"></a>
#### 020 — A: `readOpCheckpointRecords`

- Failing source: [src/core/persistence/soak-counters.ts:90](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/soak-counters.ts#L90).
- Entry/entries: `sync_soak_counters`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Exact first-record read over op sync-soak-counters and UTC day fingerprints; map each result to {counts:record}, leave arithmetic and original SQL arm unchanged. Preserve null/bad-record errors.
- `readOpCheckpointRecords`: served; admission `READ`; adapter [src/core/rust-engine/store-members/op-checkpoint.ts:6](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/op-checkpoint.ts#L6).
- Captured statement/member fingerprint(s): `f95da8f9da024ca3bcbe73e3c5eb2f72d02ad9311e0c86375a2c36199e657a72` ×1.

<a id="c021"></a>
#### 021 — D: `consumer rows`

- Failing source: [src/core/persistence/consumer-heartbeat.ts:159](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/consumer-heartbeat.ts#L159).
- Entry/entries: `serve_build_drift`, `two_consumers_on_host`, `runtime_build_skew`; **4 event(s)**; intercepted `executeRaw` ×4.
- Mapping: No native resident-consumer rows, timestamps, process/namespace/version/renewal fields. Same missing domain as19; affects three registry entries. Host file-plane evidence alone is not this database census.
- Captured statement/member fingerprint(s): `20b394344442c7d078d42a781d695de621e47cf3b85e57a4f9b8ba4abf666d6c` ×4.

<a id="c022"></a>
#### 022 — B: `countPagesByTypeAndOwner`

- Failing source: [src/commands/doctor/schema-pack-checks.ts:118](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/schema-pack-checks.ts#L118).
- Entry/entries: `schema_pack_consistency`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native schema-pack population count by type and owner; retain consistency validator.
- `countPagesByTypeAndOwner`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs:127](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs#L127); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived.rs:29](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived.rs#L29).
- Captured statement/member fingerprint(s): `141ba74d5dc69acd5e57567ddc92a92f02f20f70d84996cc52d2875270795587` ×1.

<a id="c023"></a>
#### 023 — A: `readMentionIndexStatus`

- Failing source: [src/core/mentions/stale.ts:25](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/mentions/stale.ts#L25).
- Entry/entries: `links_extraction_lag`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served mention watermark/config read; adapt UTC whole-second formatting exactly, do not use host-local formatting.
- `readMentionIndexStatus`: served; admission `READ`; adapter [src/core/rust-engine/store-members/retrieval-state.ts:5](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/retrieval-state.ts#L5).
- Captured statement/member fingerprint(s): `ffc021f25aa67c3150cb69bbb45798cedb1c0306b784e5e875bbf21d7a219bec` ×1.

<a id="c024"></a>
#### 024 — A: `listMentionSourceIds`

- Failing source: [src/core/mentions/stale.ts:31](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/mentions/stale.ts#L31).
- Entry/entries: `links_extraction_lag`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served typed list for the by-mention source scope.
- `listMentionSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/mention-pass.ts:12](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/mention-pass.ts#L12).
- Captured statement/member fingerprint(s): `7e856b330d2fb81894fb9cd8df8b8a79fc5bbbab1f5c03694ddf378db0671551` ×1.

<a id="c025"></a>
#### 025 — D: `SQL extension catalog`

- Failing source: [src/commands/doctor/checks/core-health.ts:143](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/core-health.ts#L143).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: pgvector extension/version is PostgreSQL-specific; no Rust SQL-extension state. Need an explicit engine-aware vector-store diagnostic/applicability contract, not a fake extension row or silent skip.
- Captured statement/member fingerprint(s): `7c1beee3a650c66a2c202c8c1d1face47b0e1a54f3ecb255340f1d431e81221a` ×1.

<a id="c026"></a>
#### 026 — D: `SQL upsert constraint catalog`

- Failing source: [src/core/pages-upsert-arbiter.ts:63](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/pages-upsert-arbiter.ts#L63).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: to_regclass is only first gate; full check inspects unique arbiter/index definition. Native page identity is key-based, so a native key/index invariant diagnostic is required. hasTable alone does not verify arbiter health.
- Captured statement/member fingerprint(s): `a4f63f63da88ebdb3e7813aec646082fb011494f31816b7cab979ab1da4df5ad` ×1.

<a id="c027"></a>
#### 027 — B: `readProjectionBacklog`

- Failing source: [src/core/page-state/projections.ts:672](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/page-state/projections.ts#L672).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native text-projection backlog read exists; preserve live/archive and revision eligibility.
- `readProjectionBacklog`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/link_queries/projection_backlog.rs:90](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/link_queries/projection_backlog.rs#L90); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs:117](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs#L117).
- Captured statement/member fingerprint(s): `c327d5343fd90d3109b7be798144467f532ada3e10d3b8d4d0d2702303ea5ef5` ×1.

<a id="c028"></a>
#### 028 — B: `readCounterDrift`

- Failing source: [src/commands/doctor/checks/persistence-compaction.ts:60](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/persistence-compaction.ts#L60).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native persistence counter true-up read exists, including clamp config key.
- `readCounterDrift`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs:352](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs#L352); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs:123](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs#L123).
- Captured statement/member fingerprint(s): `e05564ad4b1528822ba5dd2476add3d73a2e56f0f3a479863521178cfdfcc043` ×1.

<a id="c029"></a>
#### 029 — B: `parkedEffectCount`, `parkedEffectRows`

- Failing source: [src/commands/doctor/checks/parked-effects.ts:52](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/parked-effects.ts#L52).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native parked/unsettled effect count and rows match data-key predicates; full check also needs git push hold rows, not just first count.
- `parkedEffectCount`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/writer_status_queue.rs:670](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/writer_status_queue.rs#L670); NAPI [rust/crates/gbrain-napi/src/families/writer_status.rs:123](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/writer_status.rs#L123).
- `parkedEffectRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/writer_status_queue.rs:675](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/writer_status_queue.rs#L675); NAPI [rust/crates/gbrain-napi/src/families/writer_status.rs:133](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/writer_status.rs#L133).
- Captured statement/member fingerprint(s): `7a5cb8120174b62b060a2e10f06109959236fb2388079dbef4e9a72b754ed64c` ×1.

<a id="c030"></a>
#### 030 — B: `refreshRows`

- Failing source: [src/core/persistence/worktree-refresh.ts:1567](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/worktree-refresh.ts#L1567).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native RefreshRead::Stuck {minutes} exists in persistence/refresh_store.rs, and NAPI refreshRows; no served refreshStore facade. Preserve state list, created_at cutoff and order.
- `refreshRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/refresh_store.rs:735](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/refresh_store.rs#L735); NAPI [rust/crates/gbrain-napi/src/families/refresh_store.rs:17](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/refresh_store.rs#L17).
- Captured statement/member fingerprint(s): `ff433d4b5d7162ad7ff2efc31d1702a687f18fed74440a4418b702655b4c05e3` ×1.

<a id="c031"></a>
#### 031 — D: `SQL guarded-column catalog`

- Failing source: [src/commands/doctor/checks/managed-guard.ts:57](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/managed-guard.ts#L57).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: SQL nullability/default/identity/generated metadata is not Rust schema. Need real native write-guard/record invariant diagnostic; catalog hasColumn cannot certify this check.
- Captured statement/member fingerprint(s): `85399f6fbc143bd8f124c246981362ab9fecc82429659d78cb24ccbdcf9b8bfa` ×1.

<a id="c032"></a>
#### 032 — B: `readPublicationRefusals`

- Failing source: [src/commands/doctor/checks/managed-guard.ts:101](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/managed-guard.ts#L101).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native publication-refusal diagnostic exists; expose typed read with current time-window semantics.
- `readPublicationRefusals`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs:406](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs#L406); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs:133](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs#L133).
- Captured statement/member fingerprint(s): `b2690e072b85e49401e16b22e7f5911338d2eeb960c38a167a8a09b8ca6d26bb` ×1.

<a id="c033"></a>
#### 033 — D: `SQL CHECK/function catalog`

- Failing source: [src/core/link-source-check-repair.ts:56](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/link-source-check-repair.ts#L56).
- Entry/entries: `pgvector`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: links_link_source_check is a SQL constraint. Rust must verify its native accepted-provenance invariant separately; do not synthesize pg_constraint rows.
- Captured statement/member fingerprint(s): `edb6797c4aa6406fa3bdd34018c580828f19ffaf5490ddd5b7fa75fa7b1d7130` ×1.

<a id="c034"></a>
#### 034 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/derived-visibility.ts:31](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/derived-visibility.ts#L31).
- Entry/entries: `derived_visibility`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served live-source roster; then route deeper derived-visibility reads (native countDerivedVisibility is available), retain privacy/lineage refusal boundaries.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `ee264f6c9e2c7f39514978bdc6e4bb5d42a5216a3b4733769c101c1aea22986d` ×1.

<a id="c035"></a>
#### 035 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/git-index-lag.ts:33](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/git-index-lag.ts#L33).
- Entry/entries: `git_index_lag`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use strict_git; preserve live sources, canonical config text and path/commit fields.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `ebcb3903fa04dc154904754cfc75255a69ef7fbc2d5814b65aaccb7fab9fff7c` ×1.

<a id="c036"></a>
#### 036 — A: `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/db-ahead-of-git.ts:71](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/db-ahead-of-git.ts#L71).
- Entry/entries: `db_ahead_of_git`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served unarchived source rows contain roster fields; downstream Git-gap typed reads already exist but caller routing still required.
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `8f5c3d04d2fa47446bff98c38939285e8e9908b7e4be3034e581f193158df7ba` ×1.

<a id="c037"></a>
#### 037 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/strict-facts-outside-git.ts:30](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/strict-facts-outside-git.ts#L30).
- Entry/entries: `strict_facts_outside_git`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use strict_git for the live strict source ids; downstream outside-Git fact census must retain row scope.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `3575571d0fcfdbba71e5e0836e52381307d27a463b4e1df0676451679362d0d5` ×1.

<a id="c038"></a>
#### 038 — C: `hasTable`, `listOwnerBindings`

- Failing source: [src/commands/doctor/checks/owner-host-stale.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/owner-host-stale.ts#L21).
- Entry/entries: `owner_host_stale`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served hasTable can answer mapped persistence relation presence; native owner/binding/request reads exist, but no equivalent complete owner-activity/consumer diagnostic is served. Full check cannot be fixed by replacing catalog gate alone.
- `hasTable`: served; admission `READ`; adapter [src/core/rust-engine/store-members/eval-harness-reads.ts:38](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/eval-harness-reads.ts#L38).
- `listOwnerBindings`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/binding_reads.rs:144](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/binding_reads.rs#L144); NAPI [rust/crates/gbrain-napi/src/families/worktrees.rs:339](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/worktrees.rs#L339).
- Captured statement/member fingerprint(s): `bba9ffe014c444e11869e15e2374be467f42c074e88bd0bbcd4c71598dc14b72` ×1.

<a id="c039"></a>
#### 039 — A: `isAccessStateUnreadable`, `readAccessStateUnreadable`

- Failing source: [src/commands/doctor/checks/folder-access.ts:129](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/folder-access.ts#L129).
- Entry/entries: `access_policy_pending`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served fail-closed unreadable-policy probe; preserve its meaning before enumerating policies.
- `isAccessStateUnreadable`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-acc.ts:6](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-acc.ts#L6).
- `readAccessStateUnreadable`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access-policy-reads.ts:13](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access-policy-reads.ts#L13).
- Captured statement/member fingerprint(s): `8fa53e3b6678b4d5a137e47a5f3937979de792ca34e04ce4bc5200808adce20a` ×1.

<a id="c040"></a>
#### 040 — B: `listAccessPolicySourceIds`

- Failing source: [src/commands/doctor/checks/folder-access.ts:32](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/folder-access.ts#L32).
- Entry/entries: `access_policy_pending`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native source-state enumeration in cli_reads/export.rs exists but current registered raw_sql member is unserved. Expose or compose listSourceRecords + hasAccessPolicyState; full pending policy check has additional stamp-drift SQL.
- `listAccessPolicySourceIds`: **not served**; registered `raw_sql`; not admitted; native [rust/crates/gbrain-store/src/cli_reads/export.rs:597](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/export.rs#L597); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_export.rs:184](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_export.rs#L184).
- Captured statement/member fingerprint(s): `2cdf9ba6f4e68a558ef72a518862c8966eddfa1c63e9c36dc52a4f1346b99c84` ×1.

<a id="c041"></a>
#### 041 — A: `readAccessMembers`

- Failing source: [src/core/access/serves.ts:30](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/access/serves.ts#L30).
- Entry/entries: `unlabeled_people_folders`, `open_shared_pages`, `access_shared_source_unread`, `unscoped_multi_user_token`; **4 event(s)**; intercepted `executeRaw` ×4.
- Mapping: Use includeRemoved:false, then disabled_at==null; same enabled member ids. Retain config access.serves and derived policy logic. Do not treat failure as serves one.
- `readAccessMembers`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access-identity.ts:66](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access-identity.ts#L66).
- Captured statement/member fingerprint(s): `0fca862e2d58f5f4b7f3b9f2c2d3561c997276a13a41a956e5203b6d68330e61` ×4.

<a id="c042"></a>
#### 042 — A: `listAllSources`, `listAccessRules`

- Failing source: [src/commands/doctor/checks/access-lineage.ts:23](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/access-lineage.ts#L23).
- Entry/entries: `access_raw_only_rules`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Compose all sources including archived, list stored rules per source, filter !covers_derived, project source/rule/prefix and sort. Applied-only rules would miss pending state.
- `listAllSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/sources.ts:9](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/sources.ts#L9).
- `listAccessRules`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access-policy-reads.ts:4](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access-policy-reads.ts#L4).
- Captured statement/member fingerprint(s): `2ab8f6eb00d748b2befa39a9c1a2ca13876af226dee45f2277f523eaa9c282cf` ×1.

<a id="c043"></a>
#### 043 — A: `listAudienceAccessMembers`

- Failing source: [src/commands/doctor/checks/access-lineage.ts:36](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/access-lineage.ts#L36).
- Entry/entries: `access_raw_only_rules`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served member-kind audience + enabled/not-tombstoned list; same ids.
- `listAudienceAccessMembers`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access.ts:109](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access.ts#L109).
- Captured statement/member fingerprint(s): `ee9d07db9db8803c6bbda0cee0bb76962f882851386ae8f364e478e8fb04864d` ×1.

<a id="c044"></a>
#### 044 — A: `readAccessMembers`

- Failing source: [src/core/access/labelled-only.ts:47](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/access/labelled-only.ts#L47).
- Entry/entries: `access_labelled_only_members`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Filter enabled/nonremoved labelled_only members, preserving current member contract.
- `readAccessMembers`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access-identity.ts:66](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access-identity.ts#L66).
- Captured statement/member fingerprint(s): `a529528f99c989c776176d84c8300326e97ef4c3024b0ca836038a00bd624510` ×1.

<a id="c045"></a>
#### 045 — C: `listAccessMemberStatuses`, `listPagesReadByNobody`, `listRulePagesReadByNobody`

- Failing source: [src/commands/doctor/checks/access-pages-read-by-nobody.ts:32](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/access-pages-read-by-nobody.ts#L32).
- Entry/entries: `access_pages_read_by_nobody`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Initial member status read is served. Native page/rule nobody readers exist but unexposed; full verdict must retain groups, folder coverage and fail-closed privacy, not stop at member statuses.
- `listAccessMemberStatuses`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-acc.ts:32](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-acc.ts#L32).
- `listPagesReadByNobody`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_join.rs:54](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_join.rs#L54); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_join.rs:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_join.rs#L16).
- `listRulePagesReadByNobody`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_join.rs:75](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_join.rs#L75); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_join.rs:27](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_join.rs#L27).
- Captured statement/member fingerprint(s): `4066fd1d71a2540a9e959958e0bc82e2034edf10f84900e64e106082c8f8591d` ×1.

<a id="c046"></a>
#### 046 — A: `listAccessTokenRows`, `listOauthClients`, `readAccessMembers`

- Failing source: [src/commands/doctor/checks/access-reach.ts:82](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/access-reach.ts#L82).
- Entry/entries: `access_shared_source_unread`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Compose nonrevoked tokens, nondeleted clients and members includeRemoved:true; left-join missing/disabled/removed, sort name/kind/id, compute total before LIMIT20. Served token rows intentionally omit hash, which this check never uses.
- `listAccessTokenRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:42](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L42).
- `listOauthClients`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:8](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L8).
- `readAccessMembers`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access-identity.ts:66](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access-identity.ts#L66).
- Captured statement/member fingerprint(s): `91a19922fa8d39f2c217bfde83a88820d310705331a7528beb35c4b2bd8ef285` ×1.

<a id="c047"></a>
#### 047 — B: `listAttestCredentialRows`

- Failing source: [src/commands/doctor/checks/attest-read-access.ts:32](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/attest-read-access.ts#L32).
- Entry/entries: `attest_read_shared_scope`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native active attest-token/client rows exist. Retain to_jsonb time spelling if reused as rows; client secret removed, token hash is not needed by diagnostic and must never appear in output.
- `listAttestCredentialRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/jobs/doctor_credentials.rs:42](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/jobs/doctor_credentials.rs#L42); NAPI [rust/crates/gbrain-napi/src/families/jobs/credentials.rs:35](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/jobs/credentials.rs#L35).
- Captured statement/member fingerprint(s): `ae1e6e728b4acb500332cf383ae1a841cb339f929bbb2db03081939b1d10f2cb` ×1.

<a id="c048"></a>
#### 048 — C: `listGuestSourceRows`

- Failing source: [src/commands/doctor/checks/guest-source.ts:86](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/guest-source.ts#L86).
- Entry/entries: `guest_source`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served roster exists, but store has no guest_sources writer-list/ceiling domain. Native direct read cannot fabricate a configured guest's authority. Keep config-marked guests unknown until capability is real; readGuestSourceRow served guard already does so.
- `listGuestSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources.ts:22](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources.ts#L22).
- Captured statement/member fingerprint(s): `ba7205dfbf987f489dfc144b97e81a09c29c49bca196d5a5172019eda9eba9e5` ×1.

<a id="c049"></a>
#### 049 — D: `SQL function search_path catalog`

- Failing source: [src/commands/doctor/checks/function-search-path.ts:24](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/function-search-path.ts#L24).
- Entry/entries: `function_search_path`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No Rust pg_proc functions/search_path. Requires explicit native applicability/security diagnostic; not a missing connection.
- Captured statement/member fingerprint(s): `6c03c8646fafb52077cb43911f1e72633ffe2116dbc157822d2f9a8cb530d365` ×1.

<a id="c050"></a>
#### 050 — D: `SQL SECURITY DEFINER ledger guards`

- Failing source: [src/core/guard-ledger-checks.ts:47](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/guard-ledger-checks.ts#L47).
- Entry/entries: `guard_ledger_checks`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No native SQL function source/prosecdef/constraint catalog. Equivalent native ledger write-guard validation is a separate capability, not a fabricated pg_proc result.
- Captured statement/member fingerprint(s): `d7efdd878fb9d65c5e869dc1b9c242d48993db337821349f7d18ae74ce5042aa` ×1.

<a id="c051"></a>
#### 051 — D: `SQL server encoding`

- Failing source: [src/commands/doctor/checks/database-encoding.ts:20](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/database-encoding.ts#L20).
- Entry/entries: `database_encoding`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: SHOW server_encoding has no Rust counterpart. Rust UTF-8 record encoding is a different invariant; expose an engine-aware encoding diagnostic rather than claim a server setting exists.
- Captured statement/member fingerprint(s): `71fdbfc53f827364335a11cfbf555196ba0a35a39a8e4a8c16cbfbd3945f3bb0` ×1.

<a id="c052"></a>
#### 052 — C: `hasTable`, `hasColumn`, `listCatalogRelations`, `readCatalogSchemaVersion`

- Failing source: [src/core/schema-verify.ts:155](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/schema-verify.ts#L155).
- Entry/entries: `schema_version`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served mapped schema/catalog probes exist, but getActualColumns asks a full SQL metadata census and schema missing-tables has a separate pre-proxy sqlEngineKind guard. Need native record-schema diagnostic, preserving absent versus unmapped distinctions.
- `hasTable`: served; admission `READ`; adapter [src/core/rust-engine/store-members/eval-harness-reads.ts:38](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/eval-harness-reads.ts#L38).
- `hasColumn`: served; admission `READ`; adapter [src/core/rust-engine/store-members/eval-harness-reads.ts:41](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/eval-harness-reads.ts#L41).
- `listCatalogRelations`: served; admission `READ`; adapter [src/core/rust-engine/store-members/graduation-catalog.ts:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/graduation-catalog.ts#L16).
- `readCatalogSchemaVersion`: served; admission `READ`; adapter [src/core/rust-engine/store-members/graduation-catalog.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/graduation-catalog.ts#L21).
- Captured statement/member fingerprint(s): `e439a207776f0bd1e0591bb0389d15b3a365ff5ece58bb8ecf533988c79fe705` ×1.

<a id="c053"></a>
#### 053 — D: `SQL function bodies`

- Failing source: [src/commands/doctor/checks/schema-function-bodies.ts:34](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/schema-function-bodies.ts#L34).
- Entry/entries: `schema_function_bodies`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native backend has no SQL function definitions to diff. Need a declared engine-aware invariant diagnostic, not body hashes from invented functions.
- Captured statement/member fingerprint(s): `0caa5c140df95eb17b2239ba0b81f80a64f15f20e295e46d9da97a8e54e0f967` ×1.

<a id="c054"></a>
#### 054 — A: `readChunkVectorColumn`

- Failing source: [src/commands/doctor/checks/embedding-health.ts:331](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/embedding-health.ts#L331).
- Entry/entries: `embedding_column_registry`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served per-column probe returns existence/type/dims; compose for each declared column instead of pg_attribute/format_type. Keep real model/dimension state and explicit unsupported-vector refusals; PostgreSQL HNSW-only branch already gated.
- `readChunkVectorColumn`: served; admission `READ`; adapter [src/core/rust-engine/store-members/embedding-catalog.ts:20](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/embedding-catalog.ts#L20).
- Captured statement/member fingerprint(s): `2e95c0ae0e26635b60dcf2725765d9f1359ffe62041a579bb3bacca30963bbf2` ×1.

<a id="c055"></a>
#### 055 — A: `getConfig`

- Failing source: [src/commands/doctor/checks/embedding-identity.ts:39](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/embedding-identity.ts#L39).
- Entry/entries: `embedding_identity_unqualified`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Read embedding_model through existing typed config. Later signature census/identity members are served; do not use model default to hide absent metadata.
- `getConfig`: served; admission `READ`; adapter [src/core/rust-engine/store-members/config.ts:4](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/config.ts#L4).
- Captured statement/member fingerprint(s): `ded3dbff09c158b1585d75294709b4032181f9b51ff1fd206ae2abb8a6b30edb` ×1.

<a id="c056"></a>
#### 056 — A: `listConfigKeys`, `listAllSources`

- Failing source: [src/core/schema-pack/entity-types.ts:123](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/schema-pack/entity-types.ts#L123).
- Entry/entries: `graph_coverage`, `orphan_ratio`, `graph_signals_coverage`; **4 event(s)**; intercepted `executeRaw` ×4.
- Mapping: Replicate config LIKE schema_pack.source.% including underscore wildcard and PostgreSQL character-count substring, intersect registered sources (including archived). Existing stats.ts entityTypeEngine demonstrates native composition. Preserve original SQL arm; getHealth alone is not a type-filter replacement.
- `listConfigKeys`: served; admission `READ`; adapter [src/core/rust-engine/store-members/config.ts:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/config.ts#L14).
- `listAllSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/sources.ts:9](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/sources.ts#L9).
- Captured statement/member fingerprint(s): `9ecd8931aa15e546711725fd1ffe73f31e4c8c072056ac6ba0e1079d356e8fad` ×4.

<a id="c057"></a>
#### 057 — A: `countEntityPages`

- Failing source: [src/commands/doctor/checks/graph-health.ts:51](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/graph-health.ts#L51).
- Entry/entries: `graph_coverage`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use {excludeQuarantined:true} for first live-entity gate. Subsequent eligible aggregate is native entityGraphCoverage (unexposed); it additionally removes fixtures/template and must not be used for first count.
- `countEntityPages`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part56-carried-83.ts:38](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part56-carried-83.ts#L38).
- Captured statement/member fingerprint(s): `eb42f3c0e7127189e596cf3ba7a5c3495e6f5fe48c973d16912a721ed9bd891c` ×1.

<a id="c058"></a>
#### 058 — A: `countEntityPages`

- Failing source: [src/commands/doctor/checks/graph-health.ts:173](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/graph-health.ts#L173).
- Entry/entries: `orphan_ratio`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use sourceId with excludeQuarantined:false for exact first count; unlike57 this includes quarantined entity pages. Keep deep/full/sampled orphan algorithm separate.
- `countEntityPages`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part56-carried-83.ts:38](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part56-carried-83.ts#L38).
- Captured statement/member fingerprint(s): `ef2ece0bf968de9ee984b558cd69301675d663c7e498304b73fe4ce6ead659be` ×1.

<a id="c059"></a>
#### 059 — B: `countPagesWithMentionLinks`

- Failing source: [src/core/by-mention.ts:1316](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/by-mention.ts#L1316).
- Entry/entries: `stale_mentions`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native distinct page count exists; deeper stale-mention reads still need routing on populated brains.
- `countPagesWithMentionLinks`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:348](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L348); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:124](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L124).
- Captured statement/member fingerprint(s): `284f9638667eecde10aa5fe3b15bf22c799291c47dcca3eebcf85188c5fe8237` ×1.

<a id="c060"></a>
#### 060 — B: `listTimelineOrphanPages`

- Failing source: [src/core/timeline-extract.ts:597](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/timeline-extract.ts#L597).
- Entry/entries: `stale_mentions`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native timeline orphan read exists, current raw_sql member unserved; dry-run must stay read-only and preserve count semantics.
- `listTimelineOrphanPages`: **not served**; registered `raw_sql`; not admitted; native [rust/crates/gbrain-store/src/timeline_queries/site_reads.rs:398](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/timeline_queries/site_reads.rs#L398); NAPI [rust/crates/gbrain-napi/src/families/timeline_queries.rs:232](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/timeline_queries.rs#L232).
- Captured statement/member fingerprint(s): `094a6fdaf3c0a5123fce0b488dbf4f2016ba2ce3bcf007306ded8a328d62a83b` ×1.

<a id="c061"></a>
#### 061 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/slug-collisions.ts:22](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/slug-collisions.ts#L22).
- Entry/entries: `stale_mentions`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use roots_live_ordered for collision roots; preserve connector/root filtering in caller.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `46b322f13afbe40bfaadba6818d908f6d3e81e0aaf3b55ab1b915af4f7144f9c` ×1.

<a id="c062"></a>
#### 062 — B: `listUntiledSegmentedPageRows`

- Failing source: [src/core/page-body/body-tiling.ts:97](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/page-body/body-tiling.ts#L97).
- Entry/entries: `segmented_tiling`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native manifest-gap/coverage read exists; preserve generation visibility, live source scope, revision and LIMIT.
- `listUntiledSegmentedPageRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs#L78); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs:112](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs#L112).
- Captured statement/member fingerprint(s): `0153193fcf25a25631585175cee6e0c2d3f5657fd5301320b5b38ab96426543a` ×1.

<a id="c063"></a>
#### 063 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/timeline-history.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/timeline-history.ts#L73).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live source ids only; subsequent timeline-history native reads and nested wave reads are separate work, not fixed by roster substitution alone.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `ee264f6c9e2c7f39514978bdc6e4bb5d42a5216a3b4733769c101c1aea22986d` ×1.

<a id="c064"></a>
#### 064 — B: `readIgnoredPrivacyLabelCounts`

- Failing source: [src/commands/doctor/checks/privacy-label-ignored.ts:77](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/privacy-label-ignored.ts#L77).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native privacy-label-ignored count read exists; preserve table membership and labels.
- `readIgnoredPrivacyLabelCounts`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs:679](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs#L679); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs:90](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs#L90).
- Captured statement/member fingerprint(s): `092cb0c028357edacdf0e73a572c80d2f022552a2828d60b5299a60de9cda0dd` ×1.

<a id="c065"></a>
#### 065 — B: `countSafeIndexPending`

- Failing source: [src/commands/doctor/checks/safe-index.ts:15](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/safe-index.ts#L15).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native safe-index pending aggregate by scope exists; do not conflate with unsealed-page existence.
- `countSafeIndexPending`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs:104](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs#L104); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived.rs:17](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived.rs#L17).
- Captured statement/member fingerprint(s): `a519b73c5dd1109d4f331d046057f6458ec16c9bc1889ce7c906857064fbbf82` ×1.

<a id="c066"></a>
#### 066 — B: `countCredentialProjectionPending`

- Failing source: [src/core/page-state/credential-reseal.ts:40](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/page-state/credential-reseal.ts#L40).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native credential-reseal read exists; retain credential scope and effective watermark.
- `countCredentialProjectionPending`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs:640](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs#L640); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs#L78).
- Captured statement/member fingerprint(s): `1a9d80a10c8071fcfa9f8b0037220fd0f02139ea762222488c3c689e7234c27f` ×1.

<a id="c067"></a>
#### 067 — A: `readDoctorSources`

- Failing source: [src/core/persistence/connector-checkpoint-migration.ts:44](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/connector-checkpoint-migration.ts#L44).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use connector_keys; includes archived connector sources and incarnation.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `cb0998643708b9482ecd418e9020fd66b73badd2e2fb0af5d0e1642deb92fa71` ×1.

<a id="c068"></a>
#### 068 — D: `SQL request indexes`

- Failing source: [src/core/persistence/checkpoint-validation.ts:162](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/checkpoint-validation.ts#L162).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: to_regclass named indexes is SQL-specific. Need native required key/index invariants, not hasTable on an index or unconditional present:true.
- Captured statement/member fingerprint(s): `fb2944ffca0022048751d1ff1559ab10e69fd21a26840eb02d8088670a8faaa3` ×1.

<a id="c069"></a>
#### 069 — B: `countPersistenceRequestRows`

- Failing source: [src/commands/doctor/checks/persistence-requests.ts:77](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/persistence-requests.ts#L77).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native request growth counts exist; preserve time windows and state buckets.
- `countPersistenceRequestRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs:141](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs#L141); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs:29](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs#L29).
- Captured statement/member fingerprint(s): `0bd4c794165fb4ffed9e5b56dade1e8ae080843639f6b239673732444d2e02b7` ×1.

<a id="c070"></a>
#### 070 — B: `listRunningRequestStalls`

- Failing source: [src/commands/doctor/checks/persistence-requests.ts:150](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/persistence-requests.ts#L150).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native running-request stall rows exist, parameter max claim ms; preserve heartbeat/phase checks.
- `listRunningRequestStalls`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs:201](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs#L201); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs:64](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs#L64).
- Captured statement/member fingerprint(s): `c01e2df2b039eaa21a6814fd12fab983147c2b46ee05a19e0f613c9015bb7361` ×1.

<a id="c071"></a>
#### 071 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/persistence-requests.ts:251](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/persistence-requests.ts#L251).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Initial roster is served; later listLostCallerWrites/countCompactedCallerRefusals and terminal reads are separately served/native. Preserve exact existing caller-write failure predicate.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c072"></a>
#### 072 — A: `readDoctorSources`

- Failing source: [src/core/connectors/item-holds-store.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/connectors/item-holds-store.ts#L78).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use live_incarnations then existing connector-kind filter before checkpoint holds; archived exclusion and recreation fences stay.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `d7a7b1a98257cac828acabc3666fcce0ab9141da8db06d1b889b0c134d484766` ×1.

<a id="c073"></a>
#### 073 — A: `readLiveSyncPassRows`

- Failing source: [src/core/persistence/sync-pass-row.ts:194](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/sync-pass-row.ts#L194).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served current-incarnation checkpoint rows include value, updated_at and read_at. Existing adapter uses JS clock; add boundary parity for deadlines/clock skew before calling this byte-equivalent to database now().
- `readLiveSyncPassRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/sync-hold-store.ts:134](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/sync-hold-store.ts#L134).
- Captured statement/member fingerprint(s): `e88dde9e46c991a57276c5ad62f16989dd773dcd7159ece2c5c5a0f4dd7bc64e` ×1.

<a id="c074"></a>
#### 074 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/frontmatter-hook.ts:10](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/frontmatter-hook.ts#L10).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use paths_scoped; includes archived and respects sourceIds.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `17f345c972befcb9bd08400fba3a8017887dcf3594edc37f6ceb517b22deda7c` ×1.

<a id="c075"></a>
#### 075 — B: `listOrphanBindingRows`

- Failing source: [src/core/persistence/orphan-bindings.ts:29](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/orphan-bindings.ts#L29).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native orphan binding read exists; preserve current-incarnation and missing-source rules.
- `listOrphanBindingRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/binding_reads.rs:134](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/binding_reads.rs#L134); NAPI [rust/crates/gbrain-napi/src/families/worktrees.rs:323](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/worktrees.rs#L323).
- Captured statement/member fingerprint(s): `ca72fe0b9a28fe5064b48cf8069f829cf2641c3ae651c3831e3c1e49c72a79e5` ×1.

<a id="c076"></a>
#### 076 — A: `readRepairBrainId`, `readPersistenceBrainId`

- Failing source: [src/commands/doctor/checks/orphan-bindings.ts:47](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/orphan-bindings.ts#L47).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served brain-id read; adapt scalar into original {brain_id} shape. Keep filesystem marker checks unchanged.
- `readRepairBrainId`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-74-a1.ts:93](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-74-a1.ts#L93).
- `readPersistenceBrainId`: served; admission `READ`; adapter [src/core/rust-engine/store-members/persistence-identity.ts:8](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/persistence-identity.ts#L8).
- Captured statement/member fingerprint(s): `2b204d1d92ae6d0efdc388dcfcc5be2ad6eaa71e30b7fca909c37f9179df7673` ×1.

<a id="c077"></a>
#### 077 — A: `listCheckoutRoots`

- Failing source: [src/commands/doctor/checks/coordination-lock.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/coordination-lock.ts#L21).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served live source/host-binding UNION root roster; retain source nulls and duplicate semantics.
- `listCheckoutRoots`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources.ts:36](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources.ts#L36).
- Captured statement/member fingerprint(s): `17b3cc8d5a007206f93c45f696d1a2995de160b14bc4388b2adc5767a3835f79` ×1.

<a id="c078"></a>
#### 078 — B: `listUnboundSourcePages`

- Failing source: [src/commands/doctor/checks/unbound-source.ts:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/unbound-source.ts#L16).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native unbound-source page count exists; preserve effective default-source treatment.
- `listUnboundSourcePages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/write_guards.rs:470](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/write_guards.rs#L470); NAPI [rust/crates/gbrain-napi/src/families/write_guards.rs:176](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/write_guards.rs#L176).
- Captured statement/member fingerprint(s): `a16c976e5337869ec538ead0c1f6564eec0ffceee991279316a5ee9e776ffa4e` ×1.

<a id="c079"></a>
#### 079 — B: `readStaleEmbeddingCounts`

- Failing source: [src/commands/doctor/checks/stale-embedding-effects.ts:20](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/stale-embedding-effects.ts#L20).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native old embedding-effect count exists; retain revision and model matching.
- `readStaleEmbeddingCounts`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/embedding_candidates.rs:158](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/embedding_candidates.rs#L158); NAPI [rust/crates/gbrain-napi/src/families/journal.rs:789](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/journal.rs#L789).
- Captured statement/member fingerprint(s): `fe19e34dffbe73b5960d9269e572b217859b50ba46632cb94f25bb5c7cbb447f` ×1.

<a id="c080"></a>
#### 080 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/google-calendar.ts:18](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/google-calendar.ts#L18).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use google_connectors; filter archive/kind/incarnation before filesystem/API readability diagnostic.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `69a8a2c1221df878319241a55c09df2b710d37bc9eaaf28ece8312d6a8f7ca57` ×1.

<a id="c081"></a>
#### 081 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/google-api-access.ts:17](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/google-api-access.ts#L17).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use google_connectors, same roster as80.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `69a8a2c1221df878319241a55c09df2b710d37bc9eaaf28ece8312d6a8f7ca57` ×1.

<a id="c082"></a>
#### 082 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/atom-retirements.ts:18](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/atom-retirements.ts#L18).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served. This diagnostic builds its own atomRetirementsSql aggregate; it does NOT call guarded atoms-restore repair functions. A full native aggregate needs ledger-covered subset, origins and hold times, not just native restorable rows.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c083"></a>
#### 083 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/generations.ts:29](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/generations.ts#L29).
- Entry/entries: `timeline_history`; **3 event(s)**; intercepted `executeRaw` ×3.
- Mapping: Live-source roster served; generation retirement/held/pending helpers have native reads but require full downstream routing.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×3.

<a id="c084"></a>
#### 084 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/extractor-facts.ts:15](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extractor-facts.ts#L15).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; classifyExtractorFacts is the diagnostic path. The recentWriterVersions guard belongs to the repair planner and is NOT reached here; native classification reads still need full routing.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c085"></a>
#### 085 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/unwithdrawn-facts.ts:13](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/unwithdrawn-facts.ts#L13).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; listUnwithdrawnFacts is served, preserve dry-run/read-only route.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c086"></a>
#### 086 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/conversation-outcomes.ts:74](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/conversation-outcomes.ts#L74).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; label fact counts/candidates are served; preserve segmented label/visibility checks.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c087"></a>
#### 087 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/conversation-outcomes.ts:25](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/conversation-outcomes.ts#L25).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; downstream conversation outcomes have typed reads, preserve input freshness and source scopes.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c088"></a>
#### 088 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/captured-facts.ts:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/captured-facts.ts#L16).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; captured-fact classification members are served, do not turn unknown into zero.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c089"></a>
#### 089 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/agent-session-facts.ts:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/agent-session-facts.ts#L16).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; agent-session fact/take classification members are served.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c090"></a>
#### 090 — A: `listAllUnarchivedSourceIds`, `listRedactedFactCandidates`

- Failing source: [src/commands/doctor/checks/facts-redaction-marker.ts:15](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/facts-redaction-marker.ts#L15).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use live ids then unexpired, unsuperseded redacted candidates(ids:null), count rows. Native fact/text_repair.rs120 exactly contains [redacted filter; no bodies needed in output.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listRedactedFactCandidates`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-74-b.ts:51](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-74-b.ts#L51).
- Captured statement/member fingerprint(s): `1bbc79a4730d91876e08332bd10acc61481c83bd67381cb2b23f54b12478b022` ×1.

<a id="c091"></a>
#### 091 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/loop-facts.ts:12](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/loop-facts.ts#L12).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; downstream loopFactDrift uses raw SQL and has a native counterpart. closedLoopWithActiveFact's guard is loops_close retry logic, NOT this diagnostic path.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c092"></a>
#### 092 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/ontology-facts.ts:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/ontology-facts.ts#L14).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; listOntologyFactCandidates is served; retain scope and dry-run semantics.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c093"></a>
#### 093 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/frontmatter-keys.ts:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/frontmatter-keys.ts#L16).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; reserved-frontmatter census deeper than first gate must be ported too.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c094"></a>
#### 094 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/maintenance-drift.ts:37](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/maintenance-drift.ts#L37).
- Entry/entries: `timeline_history`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Live-source roster served; native conflict-receipt/file evidence reads are separate, preserve unknown when filesystem cannot prove drift.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c095"></a>
#### 095 — C: `hasTable`, `native JSON validation`

- Failing source: [src/commands/doctor/checks/core-health.ts:270](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/core-health.ts#L270).
- Entry/entries: `jsonb_integrity`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served hasTable can replace relation existence only. Full check examines double-encoded JSON across eight targets including subagent fields with container-like-string exceptions. Need native record integrity census or invariant proof; do not return zero from relation presence.
- `hasTable`: served; admission `READ`; adapter [src/core/rust-engine/store-members/eval-harness-reads.ts:38](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/eval-harness-reads.ts#L38).
- Captured statement/member fingerprint(s): `56987a6936b99adb399c888f664219161e3ccf2b4df9727298a83a7a371260bf` ×1.

<a id="c096"></a>
#### 096 — A: `countOffGridTakeWeights`

- Failing source: [src/commands/doctor/checks/core-health.ts:412](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/core-health.ts#L412).
- Entry/entries: `jsonb_integrity`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Existing served native weight-grid count; preserve diagnostic thresholds.
- `countOffGridTakeWeights`: served; admission `READ`; adapter [src/core/rust-engine/store-members/takes-reads.ts:52](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/takes-reads.ts#L52).
- Captured statement/member fingerprint(s): `64d8d8e73a6bd37daceb1e7d854604da9db2f4ba8376a4e8d133e652c380370a` ×1.

<a id="c097"></a>
#### 097 — B: `countPageChildOrphans`, `countOrphanChunks`

- Failing source: [src/commands/doctor/checks/core-health.ts:482](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/core-health.ts#L482).
- Entry/entries: `jsonb_integrity`; **10 event(s)**; intercepted `executeRaw` ×10.
- Mapping: Native per-child target read exists. Port all ten target predicates, including nullable-reference rules; not only first content_chunks count.
- `countPageChildOrphans`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor.rs:52](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor.rs#L52); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor.rs:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor.rs#L16).
- `countOrphanChunks`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/chunk_queries/site_reads.rs:434](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/chunk_queries/site_reads.rs#L434); NAPI [rust/crates/gbrain-napi/src/families/chunk_queries.rs:355](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/chunk_queries.rs#L355).
- Captured statement/member fingerprint(s): `1048b0ce311fd4e8071cf4509df285269dd11a1897405a8b6621e1fc28794cb7` ×1, `0f9666fae25a13cc2907afdcbebe3ddb2943a6d424423a037d2c4c6a9fa921f0` ×1, `16aae3dc9eaf062af7498e7961e19ef69763844754d02c32ba99dc8cb4be8d6c` ×1, `05a372c85e87bea8373a2260adb35d768346b3e48b6cee238171712b40f76144` ×1, `233ef8cb535d02afdd348c1174d9aaa43c08f9691c82872f2c5ae7142f2455f3` ×1, `ede082325fa12d3d5ea06d9c471b095a4ca8b4a0bb605c8a760334c6804d5573` ×1, `236440cd84f3bbb5d5c7edbfd72317b9257f246960bacfa0dafded20c4e599e2` ×1, `4d269927aa15c62642cbe14d1f03fa2f93f7675b5cff0903bfd73f18d9d66bf5` ×1, `42865a315d9b49e568a60467f6892d760c148e61066910abd7f6b814132b6dab` ×1, `cb80d32521d561ff2e7822eb723a35f88a136dab93501329cab70c8ca1d35056` ×1.

<a id="c098"></a>
#### 098 — B: `readRawProvenanceGaps`

- Failing source: [src/commands/doctor/checks/core-health.ts:560](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/core-health.ts#L560).
- Entry/entries: `jsonb_integrity`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native raw provenance aggregate exists; preserve raw payload/source handling.
- `readRawProvenanceGaps`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:234](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L234); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:56](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L56).
- Captured statement/member fingerprint(s): `1d9ff602147c3036408000a982d873855f920322c32d98c5b7369516e690a061` ×1.

<a id="c099"></a>
#### 099 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/core-health.ts:604](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/core-health.ts#L604).
- Entry/entries: `jsonb_integrity`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use config_shape. Existing adapter returns no bad configs because source config is a native object invariant; verify native writer/seed invariant with regression, not a new zero stub.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `66a292063632419d830dd9a5aa39c215858524324798a2939c87121a72aea385` ×1.

<a id="c100"></a>
#### 100 — A: `hasChunkImageVectors`

- Failing source: [src/commands/doctor/checks/data-integrity.ts:192](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/data-integrity.ts#L192).
- Entry/entries: `cross_modal_modality_backfill`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served probe is false under explicit unsupported image-vector invariant: chunks.ts rejects embedding_image on every served chunk write. Mismatch subset is therefore empty on supported native writes; report backend applicability, do not claim an absent modality column. Native seed/corruption boundary needs test. Unified-multimodal-on branch remains unsupported, not fixed by this first probe.
- `hasChunkImageVectors`: served; admission `READ`; adapter [src/core/rust-engine/store-members/embedding-catalog.ts:44](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/embedding-catalog.ts#L44).
- Captured statement/member fingerprint(s): `2108da60a1f4cb79fd4ecd7af24ee9d5da22c778b44e85315abb8d7a7f3b2742` ×1.

<a id="c101"></a>
#### 101 — B: `listTruncatedMarkdownBodies`, `countSegmentedMarkdownBodies`

- Failing source: [src/commands/doctor/checks/data-integrity.ts:328](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/data-integrity.ts#L328).
- Entry/entries: `markdown_body_completeness`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native inline/segmented markdown census exists; keep both parts and first-chunk truncation semantics.
- `listTruncatedMarkdownBodies`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_search.rs:136](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_search.rs#L136); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs:42](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs#L42).
- `countSegmentedMarkdownBodies`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_search.rs:165](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_search.rs#L165); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs:51](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs#L51).
- Captured statement/member fingerprint(s): `052b42bc2d17f143a7161da3e41d345fd11b8c384c7efdad6dd8d07737c31293` ×1.

<a id="c102"></a>
#### 102 — B: `listOversizedPages`

- Failing source: [src/commands/doctor/checks/content-quality.ts:63](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/content-quality.ts#L63).
- Entry/entries: `oversized_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native size threshold scan exists; preserve truth/body byte and source filters.
- `listOversizedPages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:138](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L138); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L16).
- Captured statement/member fingerprint(s): `8b7094913b26ec2770eeeed20c8fc7b51180f9aa779ecc967591261978756463` ×1.

<a id="c103"></a>
#### 103 — B: `listScraperJunkCandidates`

- Failing source: [src/commands/doctor/checks/content-quality.ts:134](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/content-quality.ts#L134).
- Entry/entries: `oversized_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native scraper-junk sample exists; preserve LIMIT and markers.
- `listScraperJunkCandidates`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:168](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L168); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:26](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L26).
- Captured statement/member fingerprint(s): `5bb502680d5257f4dc6622812141d6be3ffc1559f8d331877239c10ebf0941c6` ×1.

<a id="c104"></a>
#### 104 — B: `countMarkedPages`

- Failing source: [src/commands/doctor/checks/content-quality.ts:295](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/content-quality.ts#L295).
- Entry/entries: `quarantined_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use marker quarantine; existing native counts stored marker keys, not inferred truthiness.
- `countMarkedPages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:201](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L201); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:36](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L36).
- Captured statement/member fingerprint(s): `6388083082ac3c7fb255321957e3cecc2df01d27855afb1c071f7357f4a10e7a` ×1.

<a id="c105"></a>
#### 105 — B: `countMarkedPages`

- Failing source: [src/commands/doctor/checks/content-quality.ts:315](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/content-quality.ts#L315).
- Entry/entries: `quarantined_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use marker content_flag, distinct diagnostic from104.
- `countMarkedPages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:201](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L201); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:36](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L36).
- Captured statement/member fingerprint(s): `6cd9e57289bbff8158eb51cb5fc62f397ea3ec2541b8cfdaae0c7f79b2d01ec7` ×1.

<a id="c106"></a>
#### 106 — B: `countUnverifiedExtractions`

- Failing source: [src/commands/doctor/checks/extraction-sync.ts:182](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-sync.ts#L182).
- Entry/entries: `quarantined_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native recent extraction stamp read exists; preserve window and optional source.
- `countUnverifiedExtractions`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:250](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L250); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:62](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L62).
- Captured statement/member fingerprint(s): `eab377532fb0d206d61e9f30041d1891c7d38095ac90d82533b6d438f1b04fe1` ×1.

<a id="c107"></a>
#### 107 — B: `listFactsAbsorbFailureGroups`

- Failing source: [src/commands/doctor/checks/knowledge-health.ts:196](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/knowledge-health.ts#L196).
- Entry/entries: `facts_extraction_health`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native dead facts-absorb job/failure grouping exists; keep current group/count spelling.
- `listFactsAbsorbFailureGroups`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs:112](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs#L112); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_checkpoints.rs:46](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_checkpoints.rs#L46).
- Captured statement/member fingerprint(s): `e6fe3890cdc19bf658636d9737e0ad2877f6dee283ca9cccfa3a4486687e1d3b` ×1.

<a id="c108"></a>
#### 108 — B: `sampleEffectiveDates`

- Failing source: [src/commands/doctor/checks/knowledge-health.ts:480](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/knowledge-health.ts#L480).
- Entry/entries: `effective_date_health`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native effective-date sample exists, registered raw_sql member unserved; preserve sampling/order/date parser semantics.
- `sampleEffectiveDates`: **not served**; registered `raw_sql`; not admitted; native [rust/crates/gbrain-store/src/timeline_queries/site_reads.rs:216](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/timeline_queries/site_reads.rs#L216); NAPI [rust/crates/gbrain-napi/src/families/timeline_queries.rs:144](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/timeline_queries.rs#L144).
- Captured statement/member fingerprint(s): `1c905d32e2e384a2688916f3bd2fe180163a9875b3abd9e57772831b4bd9d38d` ×1.

<a id="c109"></a>
#### 109 — A: `countZeroWeightWithTakes`

- Failing source: [src/commands/doctor/checks/knowledge-health.ts:601](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/knowledge-health.ts#L601).
- Entry/entries: `salience_health`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served member returns BOTH zero_weight_with_takes and nonzero_weight; exact aggregate replacement, including soft-deleted pages. No second missing weight count.
- `countZeroWeightWithTakes`: served; admission `READ`; adapter [src/core/rust-engine/store-members/takes-reads.ts:63](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/takes-reads.ts#L63).
- Captured statement/member fingerprint(s): `de7d981a836fee24295faf2c2529d8ccf5cd7a208937e421c760bdca2355b002` ×1.

<a id="c110"></a>
#### 110 — A: `hasTable`, `readQueueHealthSignals`

- Failing source: [src/commands/doctor/checks/queue-assets.ts:44](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/queue-assets.ts#L44).
- Entry/entries: `queue_health`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served hasTable('facts') replaces catalog gate, then served queue health signals. Preserve genuinely absent domain versus failed read distinction.
- `hasTable`: served; admission `READ`; adapter [src/core/rust-engine/store-members/eval-harness-reads.ts:38](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/eval-harness-reads.ts#L38).
- `readQueueHealthSignals`: served; admission `READ`; adapter [src/core/rust-engine/store-members/jobs-health.ts:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/jobs-health.ts#L14).
- Captured statement/member fingerprint(s): `b20a24097f496d747a97a386d7a97aadcd7b3a467c6c413377a0207884af1e76` ×1.

<a id="c111"></a>
#### 111 — B: `readGlobalMaintenanceDeaths`

- Failing source: [src/commands/doctor/checks/global-maintenance-timeouts.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/global-maintenance-timeouts.ts#L21).
- Entry/entries: `global_maintenance_timeouts`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native job-check timeouts/deaths rows exist; maintain aggregate/group and timeout pattern.
- `readGlobalMaintenanceDeaths`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/jobs/checks.rs:258](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/jobs/checks.rs#L258); NAPI [rust/crates/gbrain-napi/src/families/jobs/checks.rs:27](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/jobs/checks.rs#L27).
- Captured statement/member fingerprint(s): `cdc44671164cc5d3096f5f96d9f5655ba65f965dbe7b39037573c2b1b12b71ad` ×1.

<a id="c112"></a>
#### 112 — B: `readLastFailedGlobalMaintenanceJob`

- Failing source: [src/core/minions/global-maintenance-stall.ts:58](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/minions/global-maintenance-stall.ts#L58).
- Entry/entries: `global_maintenance_stalled`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native last failed global-maintenance job includes submission time/log metadata; keep latest ordering and config gate.
- `readLastFailedGlobalMaintenanceJob`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/jobs/checks.rs:310](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/jobs/checks.rs#L310); NAPI [rust/crates/gbrain-napi/src/families/jobs/checks.rs:40](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/jobs/checks.rs#L40).
- Captured statement/member fingerprint(s): `cc7403104c103dfd2da7d84e8914cad70eb68d2b8ac1bcd5dca84eda201eb5f6` ×1.

<a id="c113"></a>
#### 113 — C: `listExpiredPages`, `listOwedExpiredPages`, `readIdentityDowngradeRows`

- Failing source: [src/core/persistence/purge-deleted.ts:277](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/purge-deleted.ts#L277).
- Entry/entries: `unattended_maintenance`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native tombstone/retirement/identity holds exist, but listExpiredPages alone omits exclusion CTE and listOwedExpiredPages has different combined holds. Need exact recordedTombstones query variant, retaining recent managed-atom holds/30-day horizon and order.
- `listExpiredPages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/retention_purge.rs:589](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/retention_purge.rs#L589); NAPI [rust/crates/gbrain-napi/src/families/retention_purge.rs:180](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/retention_purge.rs#L180).
- `listOwedExpiredPages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/retention_purge.rs:619](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/retention_purge.rs#L619); NAPI [rust/crates/gbrain-napi/src/families/retention_purge.rs:200](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/retention_purge.rs#L200).
- `readIdentityDowngradeRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/identity_downgrade.rs:298](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/identity_downgrade.rs#L298); NAPI [rust/crates/gbrain-napi/src/families/journal.rs:993](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/journal.rs#L993).
- Captured statement/member fingerprint(s): `b6ba93e6de08071744ce20ef346ed27e7cea4fa3980331c40d3f68fe3e5dd7a8` ×1.

<a id="c114"></a>
#### 114 — B: `readOldestPageCreatedAt`

- Failing source: [src/core/maintenance/status.ts:56](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/maintenance/status.ts#L56).
- Entry/entries: `unattended_maintenance`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native all-page creation minimum exists; keep DB/store clock baseline; preserve null empty-brain behavior.
- `readOldestPageCreatedAt`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:322](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L322); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:112](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L112).
- Captured statement/member fingerprint(s): `40fb2974310f018db7f2ad353047082f7bdc9a2cb2104950222d95f7c941f8a1` ×1.

<a id="c115"></a>
#### 115 — A: `readAccessMembers`, `listAccessMemberRows`

- Failing source: [src/core/access/members.ts:129](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/access/members.ts#L129).
- Entry/entries: `transcript_archive_freshness`, `owner_identity`; **2 event(s)**; intercepted `executeRaw` ×2.
- Mapping: Served member rows with groups and date codecs; pass includeRemoved correctly and retain sorted id.
- `readAccessMembers`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access-identity.ts:66](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access-identity.ts#L66).
- `listAccessMemberRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-acc.ts:9](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-acc.ts#L9).
- Captured statement/member fingerprint(s): `94212edb2fc7031d0230856d82cd41c3dffecd5c4ddbb0546999bf65981ceb5c` ×2.

<a id="c116"></a>
#### 116 — B: `listStalledEmbedBackfillSources`

- Failing source: [src/commands/doctor/checks/embed-backfill-stalled.ts:25](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/embed-backfill-stalled.ts#L25).
- Entry/entries: `embed_backfill_stalled`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native job-check source backlog scan exists.
- `listStalledEmbedBackfillSources`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/jobs/checks.rs:236](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/jobs/checks.rs#L236); NAPI [rust/crates/gbrain-napi/src/families/jobs/checks.rs:18](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/jobs/checks.rs#L18).
- Captured statement/member fingerprint(s): `adfd60399d41cd83517752e9c87ac7d9e5d9da407afe57e08043de89caef836c` ×1.

<a id="c117"></a>
#### 117 — A: `readDoctorSources`

- Failing source: [src/core/persistence/connector-account-mismatch.ts:33](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/connector-account-mismatch.ts#L33).
- Entry/entries: `connector_account_mismatch`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use live_incarnations; compare connector account identity against current incarnation, not archived rows.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `67f49b7162ac0a54e3a1b6e80fcdbfb9e94b2bbacbd543309e9f7e32211f826e` ×1.

<a id="c118"></a>
#### 118 — B: `readLegacyJobAuthority`, `readQueuedSpendRows`

- Failing source: [src/commands/doctor/checks/legacy-job-authority.ts:31](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/legacy-job-authority.ts#L31).
- Entry/entries: `legacy_job_authority`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native first member covers live authority rows + first10 active ids + terminal-keyed counts. Native second covers by-basis and all waiting ids. Retain parseSubmissionAuthority, paidJobNames filtering, first10 slicing and worker-file error classification. Five current SQL statements, not just first.
- `readLegacyJobAuthority`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/jobs/checks.rs:454](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/jobs/checks.rs#L454); NAPI [rust/crates/gbrain-napi/src/families/jobs/checks.rs:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/jobs/checks.rs#L78).
- `readQueuedSpendRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/jobs/checks.rs:486](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/jobs/checks.rs#L486); NAPI [rust/crates/gbrain-napi/src/families/jobs/checks.rs:84](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/jobs/checks.rs#L84).
- Captured statement/member fingerprint(s): `8fe51316dfb208e46433de4ed1d597884104e368e1eadff25c720fbbda96c619` ×1.

<a id="c119"></a>
#### 119 — A: `listAccessTokenRows`

- Failing source: [src/commands/doctor/checks/legacy-token-grants.ts:31](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/legacy-token-grants.ts#L31).
- Entry/entries: `legacy_token_grant_shape`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Existing served rows contain every field grantFromTokenRow and legacy diagnostic use; filter revoked_at null, sort created_at ASC then id (original list is DESC). Hash is absent but unused. If exact SELECT* row equivalence required instead, expose native listActiveAccessTokenRows(B).
- `listAccessTokenRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:42](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L42).
- Captured statement/member fingerprint(s): `456539ba058f4ee8d261a4bc01bb468f4008d61e157b1389004bc79b9301d304` ×1.

<a id="c120"></a>
#### 120 — A: `listOauthClients`, `listAccessTokenRows`

- Failing source: [src/commands/doctor/checks/grant-new-ops.ts:107](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/grant-new-ops.ts#L107).
- Entry/entries: `grant_new_ops_available`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served full OAuth rows and token grant rows suffice; filter deleted/revoked, preserve client_id ordering and grant evaluation. Native listActiveOauthClientRows also exists(B). Keep original SQL statements unchanged in SQL arm.
- `listOauthClients`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:8](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L8).
- `listAccessTokenRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:42](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L42).
- Captured statement/member fingerprint(s): `e77dd9dd09c05fe5ae2e19d956e4c9016c60d841d80f3e480b7b3ea7877ca791` ×1.

<a id="c121"></a>
#### 121 — A: `listAccessTokenRows`, `listOauthClients`, `readAccessMembers`

- Failing source: [src/commands/doctor/checks/unscoped-multi-user-token.ts:51](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/unscoped-multi-user-token.ts#L51).
- Entry/entries: `unscoped_multi_user_token`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Same credential fields sufficient (hash unused); ports first token/client scans and brainServes. Full check conditionally reaches credentialReadSources/chatChannelCensus, scope/owner/federation helpers; these need full typed routing, not default serves-one short circuit.
- `listAccessTokenRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:42](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L42).
- `listOauthClients`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:8](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L8).
- `readAccessMembers`: served; admission `READ`; adapter [src/core/rust-engine/store-members/access-identity.ts:66](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/access-identity.ts#L66).
- Captured statement/member fingerprint(s): `456539ba058f4ee8d261a4bc01bb468f4008d61e157b1389004bc79b9301d304` ×1.

<a id="c122"></a>
#### 122 — B: `listImageAssetFiles`

- Failing source: [src/commands/doctor/checks/queue-assets.ts:200](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/queue-assets.ts#L200).
- Entry/entries: `image_assets`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native registered image files/metadata scan exists; later OCR file checks stay.
- `listImageAssetFiles`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs:160](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs#L160); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived.rs:41](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived.rs#L41).
- Captured statement/member fingerprint(s): `37e58cf091f5d1728e0c0a85b37d19be6195a6a46d55ec1c45cd829d1b10f06c` ×1.

<a id="c123"></a>
#### 123 — B: `readImagePageCoverage`

- Failing source: [src/commands/doctor/checks/image-embedding-coverage.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/image-embedding-coverage.ts#L21).
- Entry/entries: `image_embedding_coverage`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native image page/chunk coverage exists. No image-vector implementation is implied.
- `readImagePageCoverage`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:364](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L364); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:133](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L133).
- Captured statement/member fingerprint(s): `c549ac7f064f20e50371dcef74fad1375a77a95c6b532b8cf49560569a9495b4` ×1.

<a id="c124"></a>
#### 124 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/consolidation-cycle.ts:53](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/consolidation-cycle.ts#L53).
- Entry/entries: `sync_freshness`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use live_path_ids with scope; keep sync consolidation mode and child backlog reads.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `54a33aee0c81c5ad64c6e018380d44c78fafb85143f7425aa10e4509b168695d` ×1.

<a id="c125"></a>
#### 125 — B: `listContentHashDuplicates`

- Failing source: [src/commands/doctor/checks/extraction-sync.ts:224](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-sync.ts#L224).
- Entry/entries: `sync_freshness`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native live content-hash duplicates exist; preserve nonempty hash, group order and source set.
- `listContentHashDuplicates`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:265](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L265); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:75](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L75).
- Captured statement/member fingerprint(s): `e32053175b9eec5c868b6fc2648aa72263d6cfd751955aa7654fe67c2c4e5bba` ×1.

<a id="c126"></a>
#### 126 — C: `listPages`, `getChunks`

- Failing source: [src/commands/doctor/checks/extraction-sync.ts:310](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-sync.ts#L310).
- Entry/entries: `sync_freshness`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No exact aggregate native member located; served listPages(type code,include-unsealed chunk reads) plus getChunks can count missing symbol_name/language per live code page, but must keyset beyond defaults and include raw/unsealed chunks, no source/archive/policy loss. Prefer new bounded native count over N+1 scan; Rust implementation likely small.
- `listPages`: served; admission `READ`; adapter [src/core/rust-engine/store-members/pages.ts:101](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/pages.ts#L101).
- `getChunks`: served; admission `READ`; adapter [src/core/rust-engine/store-members/chunks.ts:71](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/chunks.ts#L71).
- Captured statement/member fingerprint(s): `c5936243717c33b9b12306b84bbc025230b857a1fa9f0bbdb5adbacf6c1a4f0a` ×1.

<a id="c127"></a>
#### 127 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/extraction-sync.ts:385](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-sync.ts#L385).
- Entry/entries: `sync_freshness`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use roots_live_fallback for live roots; leave historical SQL fallback bytes untouched.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `1ea47e3b2caa95cc3db44cbedb10cd18e5281cf2932a2ed5d5901993a6dcb682` ×1.

<a id="c128"></a>
#### 128 — A: `listSourceRecords`

- Failing source: [src/commands/doctor/checks/extraction-sync.ts:389](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-sync.ts#L389).
- Entry/entries: `sync_freshness`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: All source records including archived, filter local_path !==null and project config; roots_live variants would wrongly drop archived roots needed for undeclared DB-only comparison.
- `listSourceRecords`: served; admission `READ`; adapter [src/core/rust-engine/store-members/cli-reads-import.ts:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/cli-reads-import.ts#L14).
- Captured statement/member fingerprint(s): `833b7e5752c75a629a5e7f64b6bc0dbc4480a61ba9462856758d6e53f341a8d8` ×1.

<a id="c129"></a>
#### 129 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/git-convergence.ts:316](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/git-convergence.ts#L316).
- Entry/entries: `git_convergence`, `checkout_lagging`, `foreign_writers`; **3 event(s)**; intercepted `executeRaw` ×3.
- Mapping: Use roots_live_ordered, retain connector exclusions and config sync.repo_path. Fixes first shared propagated barrier in git_convergence, checkout_lagging and foreign_writers; full diagnostics include additional raw queries on populated roots.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `46b322f13afbe40bfaadba6818d908f6d3e81e0aaf3b55ab1b915af4f7144f9c` ×3.

<a id="c130"></a>
#### 130 — D: `memory_proposals`

- Failing source: [src/core/persistence/memory-proposals.ts:403](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/memory-proposals.ts#L403).
- Entry/entries: `memory_proposals_pending`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No native memory_proposals storage/writer/seed/read family found in either Rust crate. Shared readPendingProposalSummary exists but unserved and cannot manufacture awaiting-owner data/expiry. Need real native proposal domain or an explicitly approved domain-absence/applicability contract; zero is forbidden as an invented answer.
- Captured statement/member fingerprint(s): `cee9c884d30b74a3d858f4f51221e5df2384429d3346db3b7ea5807718ff1421` ×1.

<a id="c131"></a>
#### 131 — A: `listSourceRecords`, `countSourcePages`

- Failing source: [src/core/sources-ops.ts:947](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/sources-ops.ts#L947).
- Entry/entries: `rules_regression`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Source rows + {includeDeleted:false} exact live page count, preserve includeArchived, explicit allowedSourceIds:[], default-first ordering/config parsing/date formatting. Then runRulesCheck uses served listPages/searchKeyword, not raw SQL. Source roster alone would merely expose countVisiblePages raw query.
- `listSourceRecords`: served; admission `READ`; adapter [src/core/rust-engine/store-members/cli-reads-import.ts:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/cli-reads-import.ts#L14).
- `countSourcePages`: served; admission `READ`; adapter [src/core/rust-engine/store-members/cli-sources.ts:56](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/cli-sources.ts#L56).
- Captured statement/member fingerprint(s): `446b8f7486d726e94a300f5d1ee95e73103e4f655effcf9d77b3b6533b228db2` ×1.

<a id="c132"></a>
#### 132 — A: `hasTable`, `factRelinkAttemptsTableExists`

- Failing source: [src/commands/doctor/checks/unlinked-facts.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/unlinked-facts.ts#L78).
- Entry/entries: `unlinked_facts`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served relation-existence reads replace first catalog tuple; downstream relink candidate/outcome stats are typed/native and must be retained, not inferred from table existence.
- `hasTable`: served; admission `READ`; adapter [src/core/rust-engine/store-members/eval-harness-reads.ts:38](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/eval-harness-reads.ts#L38).
- `factRelinkAttemptsTableExists`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71a.ts:82](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71a.ts#L82).
- Captured statement/member fingerprint(s): `0dd9fc9f0d68b6174e478756dc10582c554e0589ef7ec7b7f8deda9e7a0d53b8` ×1.

<a id="c133"></a>
#### 133 — B: `readChronicleLedger`

- Failing source: [src/core/chronicle/ledger-stats.ts:29](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/chronicle/ledger-stats.ts#L29).
- Entry/entries: `auto_chronicle`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native counts,reasons,calls,principals cover all four ledger-stat SQL reads; map to ChronicleLedgerStats. Full auto_chronicle ALSO always calls readChronicleDuplicateEvents after settings: no exact duplicate-surplus native read found; event arrays exist in LedgerRecord, so add native census or proven composition (not zero).
- `readChronicleLedger`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/chronicle_ledger.rs:463](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/chronicle_ledger.rs#L463); NAPI [rust/crates/gbrain-napi/src/families/chronicle_ledger.rs:50](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/chronicle_ledger.rs#L50).
- Captured statement/member fingerprint(s): `6a480f3e9792dbe0367c99d1f4c677998dbfc17be1c5e727c5414b69afd4da2b` ×1.

<a id="c134"></a>
#### 134 — A: `countPendingWakeForgets`

- Failing source: [src/commands/doctor/checks/wakeshift.ts:41](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/wakeshift.ts#L41).
- Entry/entries: `wakeshift`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served exact pending-forget count for disabled branch observed. Enabled branch native readWakeDoctor covers watch states/id_reused, unregistered crons, stale/dead forgets but is unexposed; liveAccessMembers still uses raw SQL and must use member rows. Keep configured/key branches and terms checks.
- `countPendingWakeForgets`: served; admission `READ`; adapter [src/core/rust-engine/store-members/wake-reads.ts:13](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/wake-reads.ts#L13).
- Captured statement/member fingerprint(s): `47f5cb52c966335f675d66834f6606f9ecd54bd9c3e70a80206459b665441d55` ×1.

<a id="c135"></a>
#### 135 — D: `PostgreSQL planner statistics`

- Failing source: [src/core/planner-stats.ts:175](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/planner-stats.ts#L175).
- Entry/entries: `planner_stats_stale`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: pg_stat_user_tables/reltuples/analyze state have no Rust SQL planner counterpart. Need engine-aware statistics health diagnostic/applicability decision; do not simulate recent:true.
- Captured statement/member fingerprint(s): `8f5c905488afc470f6c72d27df40d6ec0a3f997e8df7f01af87e1ea65c7a631c` ×1.

<a id="c136"></a>
#### 136 — A: `readFeedbackStatus`

- Failing source: [src/core/feedback/store.ts:392](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/feedback/store.ts#L392).
- Entry/entries: `retrieval_feedback_health`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served feedback health aggregate; preserve scoring/config and timestamp handling.
- `readFeedbackStatus`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-acc.ts:13](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-acc.ts#L13).
- Captured statement/member fingerprint(s): `b1fbb665afa1a3ecfb1eb6b32eea07c2bb8acf77f31af5dc055fff9dc4105fe6` ×1.

<a id="c137"></a>
#### 137 — B: `countTranscriptImportPages`

- Failing source: [src/commands/doctor/checks/transcript-secrets.ts:30](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/transcript-secrets.ts#L30).
- Entry/entries: `transcript_secret_exposure`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native transcript-import page count exists; deeper secret-exposure probes may execute only for populated pages and need separate typed routing.
- `countTranscriptImportPages`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:288](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L288); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:81](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L81).
- Captured statement/member fingerprint(s): `5f13033eddbae4ca843c7f2307bdb17e9f14d323935e3e47ff5389b472c0bc4d` ×1.

<a id="c138"></a>
#### 138 — C: `native revision invariant`

- Failing source: [src/core/page-state/revision-backfill-schema.ts:55](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/page-state/revision-backfill-schema.ts#L55).
- Entry/entries: `revision_backfill`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: SQL NOT NULL/pg_attribute backfill status differs from native mandatory revision records; current native page-state primitives can validate revisions but no matching backfill-status diagnostic located. Preserve pending/partial/corrupt distinctions rather than report migration complete unconditionally.
- Captured statement/member fingerprint(s): `e20ecf35cb81593603353249a1fc07c9cded29aa560e0e0e2e0a91126d9ce87b` ×1.

<a id="c139"></a>
#### 139 — B: `countPageTrustTiers`, `countRowTrustTiers`

- Failing source: [src/core/trust/backfill.ts:788](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/trust/backfill.ts#L788).
- Entry/entries: `trust_tiers`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native page + fact/take/timeline tier counts exist; use all four, preserving null/unrecognized tiers and deleted-page treatment.
- `countPageTrustTiers`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:333](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L333); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:118](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L118).
- `countRowTrustTiers`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_facts_trust.rs:200](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_facts_trust.rs#L200); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_facts_trust.rs:43](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_facts_trust.rs#L43).
- Captured statement/member fingerprint(s): `2095cc653ee85c754f1f963b4ded6a1c7edef554d9a0c4eeb5a20e0929155d92` ×1.

<a id="c140"></a>
#### 140 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/provenance-stamp-drift.ts:22](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/provenance-stamp-drift.ts#L22).
- Entry/entries: `provenance_stamp_drift`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served live-source roster; provenance stamp drift deeper read must retain caller/write-origin fields, not just page trust.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c141"></a>
#### 141 — A: `readOpCheckpointRecord`

- Failing source: [src/core/eligibility/scan.ts:59](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/eligibility/scan.ts#L59).
- Entry/entries: `trust_scan`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served parent record contains completed_keys; apply existing first-element and detector-version validation. Native readTrustScanCursor is an unserved direct alternative.
- `readOpCheckpointRecord`: served; admission `READ`; adapter [src/core/rust-engine/store-members/op-checkpoint.ts:18](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/op-checkpoint.ts#L18).
- Captured statement/member fingerprint(s): `3d1be405e8bc3d0c68a1acaa26be1071ce1e5d40c33ee208f296c0678dcf05ad` ×1.

<a id="c142"></a>
#### 142 — A: `getConfig`

- Failing source: [src/core/eligibility/scan.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/eligibility/scan.ts#L78).
- Entry/entries: `trust_scan`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Existing config value for write_gate.scan_baseline, retain JSON parse/version check and conservative error handling.
- `getConfig`: served; admission `READ`; adapter [src/core/rust-engine/store-members/config.ts:4](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/config.ts#L4).
- Captured statement/member fingerprint(s): `32d050605cb95dccb4dcc33a20003cfd10f1fd8e194c317d54e08869acb32e9c` ×1.

<a id="c143"></a>
#### 143 — B: `countUnscannedTrustRows`

- Failing source: [src/core/eligibility/scan.ts:206](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/eligibility/scan.ts#L206).
- Entry/entries: `trust_scan`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native TrustScanQuery supports table,tiers,afterId,until; exact count for all four tables, unlike paginated listTrustScanRows or raw tier totals.
- `countUnscannedTrustRows`: **not served**; registered `pages`; not admitted; native [rust/crates/gbrain-store/src/trust/tier_reads.rs:295](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/trust/tier_reads.rs#L295); NAPI [rust/crates/gbrain-napi/src/families/trust_tier_reads.rs:54](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/trust_tier_reads.rs#L54).
- Captured statement/member fingerprint(s): `40a89d985fd3b3be1335af7c8af922b8b22f27285fd4c6d90f5e3f22dc6f4b7c` ×1.

<a id="c144"></a>
#### 144 — A: `readDoctorSources`

- Failing source: [src/core/trust/claim.ts:215](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/trust/claim.ts#L215).
- Entry/entries: `trust_sources_unclaimed`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use claim_candidates (live nonconnectors, claimed and lifted bits) retaining operator-curated tier and pending lift logic.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `60db2bae5f3b0ca36dd9b5f50144472db7855a5450c97bbc3eab63beb6cb5c46` ×1.

<a id="c145"></a>
#### 145 — D: `page-bound hold/rename diagnostic`

- Failing source: [src/commands/doctor/checks/trust-release-unpreviewed.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/trust-release-unpreviewed.ts#L21).
- Entry/entries: `trust_release_unpreviewed_fields`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native HoldRecord lacks page_id/page_candidates, so released-fact latest-hold predicate and rename-aware attribution cannot be expressed faithfully with listWriteGateHoldRows. Needs native bound-hold state plus exact read, not filtering old shape.
- Captured statement/member fingerprint(s): `8612a5c0899f603c1db517037247a30da2197c58d22bbbe0d91a1cbbcc3867bd` ×1.

<a id="c146"></a>
#### 146 — D: `ambiguous page-bound holds`

- Failing source: [src/commands/doctor/checks/write-gate-hold-ambiguous.ts:20](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/write-gate-hold-ambiguous.ts#L20).
- Entry/entries: `write_gate_hold_ambiguous`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native HoldRecord and to_row lack page_id/page_candidates entirely; listWriteGateHoldRows is NOT equivalent. Add/seed/persist real binding/candidate fields and ascending first50 + full total predicate, with migration/parity. This makes full12-blocker fix require rust/ edits.
- Captured statement/member fingerprint(s): `09f4c4b14a4d272cb2abc4c2863ce8dd8f9f8bd46e18bf15a86be7794bba4070` ×1.

<a id="c147"></a>
#### 147 — D: `native complete-evidence/hold reachability`

- Failing source: [src/commands/doctor/checks/write-gate-holds-stranded.ts:101](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/write-gate-holds-stranded.ts#L101).
- Entry/entries: `write_gate_holds_stranded`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: SQL row_security_active is a fail-closed completeness guard, not optional boilerplate. Rust has no SQL RLS; native read must establish complete snapshot and rename/candidate-aware hold applicability. Same missing page-bound fields as146; retain row/deadline budgets and unknown results.
- Captured statement/member fingerprint(s): `d2ff7d2f8e0e43f18c055db3e0c43792b6b7426e7323f693b0af7612e25b45a2` ×1.

<a id="c148"></a>
#### 148 — B: `listCorePageRows`

- Failing source: [src/core/core-memory.ts:271](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/core-memory.ts#L271).
- Entry/entries: `core_memory`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native always_load pages respect generation marks, privacy, floor, suppression and withdrawals. Need adapter plus body_storage/segmented/revision shape conversion; preserve existing source/exclude filters and body-window handling, not just name match.
- `listCorePageRows`: **not served**; registered `pages`; not admitted; native [rust/crates/gbrain-store/src/trust/tier_reads.rs:194](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/trust/tier_reads.rs#L194); NAPI [rust/crates/gbrain-napi/src/families/trust_tier_reads.rs:28](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/trust_tier_reads.rs#L28).
- Captured statement/member fingerprint(s): `f49ddd2819fbd0b72985c5498eb8e6d37da3aa90791328a22e7b9f5d55ab86c5` ×1.

<a id="c149"></a>
#### 149 — B: `listOwnerBindings`

- Failing source: [src/core/persistence/consumer-diagnostics.ts:111](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/consumer-diagnostics.ts#L111).
- Entry/entries: `two_consumers_on_host`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native owner/worktree binding rows exist; preserve host identity mismatch evidence. Consumer liveness portion remains missing domain19/21.
- `listOwnerBindings`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/binding_reads.rs:144](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/binding_reads.rs#L144); NAPI [rust/crates/gbrain-napi/src/families/worktrees.rs:339](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/worktrees.rs#L339).
- Captured statement/member fingerprint(s): `09c4d5dad270c2f0d597d365069c6f87c5aec12e0daa3028bfb1b85200a5bf96` ×1.

<a id="c150"></a>
#### 150 — C: `listOpCheckpointRows`, `native request/page reads`

- Failing source: [src/core/persistence/atom-maintenance.ts:1349](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/atom-maintenance.ts#L1349).
- Entry/entries: `extract_atoms_held_failed`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Exact held-managed-atom diagnostic is absent; native checkpoint/request/page primitives contain inputs. Need full DISTINCT ON latest hold, current incarnation, superseding success, receipt-expired child checks, page revision and storage-role filters; not just list held=true.
- `listOpCheckpointRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs:137](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs#L137); NAPI [rust/crates/gbrain-napi/src/families/op_checkpoint.rs:386](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/op_checkpoint.rs#L386).
- Captured statement/member fingerprint(s): `0f11fb3693597da21eb8e9683ec280445306b529c56aea13329b840bb06b7a60` ×1.

<a id="c151"></a>
#### 151 — D: `model batch ledger`

- Failing source: [src/core/ai/batch/ledger.ts:247](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/ai/batch/ledger.ts#L247).
- Entry/entries: `model_batches_stuck`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No native model_batches/model_batch_items family found. hasTable can distinguish mapped tables but cannot answer outstanding provider batch health. Need real native ledger or explicitly approved absent-domain contract; no successful empty result to hide unsupported batches.
- Captured statement/member fingerprint(s): `2ee473fd7b6772d2a4b8cd3e998003997f331ba00e649b2fcdf1c240758dc544` ×1.

<a id="c152"></a>
#### 152 — B: `listAmbiguousExtractionInputs`

- Failing source: [src/commands/doctor/checks/extraction-input.ts:67](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-input.ts#L67).
- Entry/entries: `extraction_input_truncated`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native extraction-input ambiguity read exists; preserve first sample and counts.
- `listAmbiguousExtractionInputs`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs:129](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs#L129); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs:126](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs#L126).
- Captured statement/member fingerprint(s): `94e5153c2ac2c7e40afbfc5eae0acb4d1fdfb9c29ad6a2cccfea67118bc46232` ×1.

<a id="c153"></a>
#### 153 — B: `listExtractionInputReceipts`

- Failing source: [src/commands/doctor/checks/extraction-input.ts:93](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/extraction-input.ts#L93).
- Entry/entries: `extraction_input_truncated`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native receipts include truncated/failed windows and purge-sweep reason. Preserve status parsing and ordering.
- `listExtractionInputReceipts`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs:165](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs#L165); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs:135](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs#L135).
- Captured statement/member fingerprint(s): `6121fc5b12336f4e43e7ad7927b41303792a3b0b7a9ae0828881500c8ad80bd7` ×1.

<a id="c154"></a>
#### 154 — B: `listUnpricedDerivationModels`

- Failing source: [src/commands/doctor/checks/derivation-pricing.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/derivation-pricing.ts#L21).
- Entry/entries: `derivation_unpriced_model`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native derivation model census exists; preserve true missing prices versus absent rows.
- `listUnpricedDerivationModels`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs:269](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs#L269); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs:144](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs#L144).
- Captured statement/member fingerprint(s): `2bbd59bad4e1fc65fc8a8d9a7c7bfbb1c3ce9b63b3b5b1a2bc140954ed578a88` ×1.

<a id="c155"></a>
#### 155 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/core/ghost-pages.ts:315](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/ghost-pages.ts#L315).
- Entry/entries: `ghost_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served source gate; later ghost-page preview queries and linked page/version proof are separate typed routing work, not fixed by source ids alone.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c156"></a>
#### 156 — D: `SQL origin index catalog`

- Failing source: [src/core/persistence/origin-index.ts:30](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/origin-index.ts#L30).
- Entry/entries: `origin_twins`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native origin-path keyspace exists but no SQL named index. Need actual native index/key consistency diagnostic; do not return present:true based on backend kind.
- Captured statement/member fingerprint(s): `af0964c9727335a86931ec51b9894a2e7c5ea506b222c78e71b7b96dac778f33` ×1.

<a id="c157"></a>
#### 157 — B: `listSlugPathCandidates`

- Failing source: [src/commands/doctor/checks/slug-path-mismatch.ts:63](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/slug-path-mismatch.ts#L63).
- Entry/entries: `slug_path_mismatch`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native source-scoped candidate pages exist; preserve path normalization, sourceId filter and sample limits.
- `listSlugPathCandidates`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:429](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L429); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:151](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L151).
- Captured statement/member fingerprint(s): `ce685d0280c41a6b26d19e0fdb3ba32c74a3f9545fcb151a882a729c410a1905` ×1.

<a id="c158"></a>
#### 158 — B: `readIdentityDowngradeRows`

- Failing source: [src/core/sync-identity-downgrades.ts:104](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/sync-identity-downgrades.ts#L104).
- Entry/entries: `rename_identity_downgrades`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native IdentityDowngradeSpec op+sourceIds performs old tombstone/incarnation/disposition validation and new live slugs, preserving recorded_at/fingerprint ordering; expose typed member.
- `readIdentityDowngradeRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/identity_downgrade.rs:298](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/identity_downgrade.rs#L298); NAPI [rust/crates/gbrain-napi/src/families/journal.rs:993](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/journal.rs#L993).
- Captured statement/member fingerprint(s): `80a9196ca7898767bbbdcc6a9c71dbe606c68ec1699ac902d5c616164486e2de` ×1.

<a id="c159"></a>
#### 159 — D: `SQL row-security evidence guard`

- Failing source: [src/core/repair/slug-spelling-guards.ts:43](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/repair/slug-spelling-guards.ts#L43).
- Entry/entries: `legacy_slug_spellings`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No native SQL RLS. Need complete native source/page/alias/rename diagnostic with same fail-closed hidden-evidence contract; do not remove guard and run partial SQL-like scan. Later slug spelling scans have their own native alternatives.
- Captured statement/member fingerprint(s): `16fa7b49b35fa9cd1d3df2ad9b733d83c512dd0822a3be6122e91165b069056b` ×1.

<a id="c160"></a>
#### 160 — C: `listOpCheckpointRows`, `native tombstones`

- Failing source: [src/core/persistence/purge-parks.ts:48](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/purge-parks.ts#L48).
- Entry/entries: `purge_parked_pages`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: No exact exposed purge-park read; compose checkpoint first records with exact deleted_us tombstone match. listDerivedOriginParks is a different op/shape and not an automatic substitute.
- `listOpCheckpointRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs:137](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs#L137); NAPI [rust/crates/gbrain-napi/src/families/op_checkpoint.rs:386](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/op_checkpoint.rs#L386).
- Captured statement/member fingerprint(s): `b418b1e65475e9c0c8e0ca77047e7b4b92252e0eb0fa07fd82716301b5cf0458` ×1.

<a id="c161"></a>
#### 161 — A: `listDerivedOriginParks`

- Failing source: [src/core/persistence/derived-origin-hold.ts:111](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/persistence/derived-origin-hold.ts#L111).
- Entry/entries: `derived_origin_parked`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served exact park read joins current tombstone, returns row.park and native ordering; retain caller validation.
- `listDerivedOriginParks`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-checkpoints.ts:8](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-checkpoints.ts#L8).
- Captured statement/member fingerprint(s): `b6c02d7dfb3a21d5c650cf5fcf1965be28ac28f17069b2e5dc1032ae854340b0` ×1.

<a id="c162"></a>
#### 162 — B: `listRecentPurgeRequests`

- Failing source: [src/commands/doctor/checks/purge-mirror.ts:27](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/purge-mirror.ts#L27).
- Entry/entries: `purge_mirror`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native request purge-mirror diagnostics exist; preserve window and row-state matching.
- `listRecentPurgeRequests`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/facts/page_purges.rs:504](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/facts/page_purges.rs#L504); NAPI [rust/crates/gbrain-napi/src/families/page_purges.rs:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/page_purges.rs#L14).
- Captured statement/member fingerprint(s): `6503dba1aae1aaffdbe5c656fc5cfbe1ec9112d5ea73e7d90a16f2999b2fb2de` ×1.

<a id="c163"></a>
#### 163 — C: `readDerivationPurgeState`

- Failing source: [src/commands/doctor/checks/derivation-purge-sweeps.ts:21](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/derivation-purge-sweeps.ts#L21).
- Entry/entries: `derivation_purge_sweeps`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served per-request purge state exists but cannot enumerate all sweeps/request refs/created_at. Native SweepRecord is real pending state; missing aggregate enumeration diagnostic, including appropriate backend stalled/lock semantics. Never substitute [] because no sweeper runs.
- `readDerivationPurgeState`: served; admission `READ`; adapter [src/core/rust-engine/store-members/purge-receipt.ts:6](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/purge-receipt.ts#L6).
- Captured statement/member fingerprint(s): `379f672ae3f71e953b2b003dab5e9c3f0b07438b54cc262d8552cdd725155fd8` ×1.

<a id="c164"></a>
#### 164 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/missing-recorded-files.ts:24](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/missing-recorded-files.ts#L24).
- Entry/entries: `missing_recorded_files`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served source roster; downstream missing-file/page checkpoint reads preserve file-plane errors and source scope.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c165"></a>
#### 165 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/overwritten-edits.ts:22](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/overwritten-edits.ts#L22).
- Entry/entries: `sync_overwritten_db_edits`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served source roster; native listOverwriteCandidates exists unexposed for deeper exact version comparison.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c166"></a>
#### 166 — A: `listAllUnarchivedSourceIds`, `listUnarchivedSourceRows`

- Failing source: [src/commands/doctor/checks/rows-behind.ts:34](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/rows-behind.ts#L34).
- Entry/entries: `sync_rows_behind_checkpoint`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served source roster; deeper rows-behind checkpoint and revision reads must preserve current incarnation.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listUnarchivedSourceRows`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:78](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L78).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c167"></a>
#### 167 — A: `listAllUnarchivedSourceIds`, `listLivePersonTitles`

- Failing source: [src/commands/doctor/checks/entity-duplicates.ts:52](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/entity-duplicates.ts#L52).
- Entry/entries: `person_title_duplicates`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served live-source roster and person title rows; retain normalization and cross-source duplicate policy.
- `listAllUnarchivedSourceIds`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-71b.ts:79](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-71b.ts#L79).
- `listLivePersonTitles`: served; admission `READ`; adapter [src/core/rust-engine/store-members/part7b-72.ts:54](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/part7b-72.ts#L54).
- Captured statement/member fingerprint(s): `94cc3c7ecf0492f997c4904a9f921f62a7faf2c625518ddf7dfede117ecab751` ×1.

<a id="c168"></a>
#### 168 — B: `listIdentityDecisions`

- Failing source: [src/commands/doctor/checks/entity-duplicates.ts:135](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/entity-duplicates.ts#L135).
- Entry/entries: `entity_duplicates`; **1 event(s)**; intercepted `listIdentityDecisions` ×1.
- Mapping: Native returns decisions,pending,revision with decision-id order, exact member mismatch reasons; NAPI exists, adapter/admission absent. Not a raw SQL refusal: capability pages.
- `listIdentityDecisions`: **not served**; registered `pages`; not admitted; native [rust/crates/gbrain-store/src/identity_reviews.rs:322](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/identity_reviews.rs#L322); NAPI [rust/crates/gbrain-napi/src/families/entity_identities.rs:106](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/entity_identities.rs#L106).
- Captured statement/member fingerprint(s): `b07a4677d32e0e81a3c5ae7a486a24f9eaac935fbfdf642e03c5ff1d3d6241aa` ×1.

<a id="c169"></a>
#### 169 — B: `listIdentityDecisions`

- Failing source: [src/commands/doctor/checks/entity-duplicates.ts:230](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/entity-duplicates.ts#L230).
- Entry/entries: `dedupe_auto_links`; **1 event(s)**; intercepted `listIdentityDecisions` ×1.
- Mapping: Same native decision state; retain date text and link provenance constraints for dedupe-auto-links.
- `listIdentityDecisions`: **not served**; registered `pages`; not admitted; native [rust/crates/gbrain-store/src/identity_reviews.rs:322](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/identity_reviews.rs#L322); NAPI [rust/crates/gbrain-napi/src/families/entity_identities.rs:106](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/entity_identities.rs#L106).
- Captured statement/member fingerprint(s): `b07a4677d32e0e81a3c5ae7a486a24f9eaac935fbfdf642e03c5ff1d3d6241aa` ×1.

<a id="c170"></a>
#### 170 — B: `listLocalEditAdoptions`

- Failing source: [src/commands/doctor/checks/local-edit-adoptions.ts:22](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/local-edit-adoptions.ts#L22).
- Entry/entries: `local_edit_adoptions`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native committed-receipt adoption count/paths read exists. Current catch returns ok and no items, masking refusal; do not preserve that false empty signal as a fix.
- `listLocalEditAdoptions`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs:472](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs#L472); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs:151](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs#L151).
- Captured statement/member fingerprint(s): `52eb869b3c6f4629fda49f03e572109ff890777cb62f5bc0b945f23ef802a7b0` ×1.

<a id="c171"></a>
#### 171 — D: `outside-fence acceptance fingerprint`

- Failing source: [src/core/transcripts/fence-acceptance.ts:45](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/transcripts/fence-acceptance.ts#L45).
- Entry/entries: `outside_content_fences`; **1 event(s)**; intercepted `transaction` ×1.
- Mapping: transaction itself is served; nested tx.executeRaw(SET LOCAL TimeZone UTC) refuses. Native listOutsideContentFenceCounts lacks page_id,fingerprint,content_hash,importer/current-text and legacy provenance. Full exact acceptance needs real native row JSON canonicalization/hash/read, preserving projection-key subtraction and UTC spelling. Counts-only replacement is unsafe.
- Captured statement/member fingerprint(s): `eb70ea6812ad944bd7151e0686893a8420ab4e58681cd8f3cf7fead3350d2d7d` ×1.

<a id="c172"></a>
#### 172 — B: `readMcpRequestLogBytes`, `countMcpRequestLogRows`, `hasMcpLogRowsPastWindow`

- Failing source: [src/commands/doctor/checks/mcp-request-log.ts:43](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/mcp-request-log.ts#L43).
- Entry/entries: `mcp_request_log_retention`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native metrics exist. Bytes are KV key+record bytes, not PG relation pages: explicit backend-metric contract needed. Full retention diagnostic also needs bounded row count and oldest-window evidence.
- `readMcpRequestLogBytes`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs:22](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs#L22); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_acc.rs:16](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_acc.rs#L16).
- `countMcpRequestLogRows`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs:35](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs#L35); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_acc.rs:22](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_acc.rs#L22).
- `hasMcpLogRowsPastWindow`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs:57](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs#L57); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_acc.rs:32](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_acc.rs#L32).
- Captured statement/member fingerprint(s): `2c0a5cc9ce898edb776c07ef015cd811ae784222222f601cc951e01b2e1645c1` ×1.

<a id="c173"></a>
#### 173 — A: `readDoctorSources`

- Failing source: [src/commands/doctor/checks/storage-manifest.ts:26](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/storage-manifest.ts#L26).
- Entry/entries: `storage_manifest`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use storage_shelf with sourceId; exact live source path/config record, preserve missing source.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `f406b1bce6252798b847cadf3981659f7afb5b527385a4b691d671a8c99ef485` ×1.

<a id="c174"></a>
#### 174 — B: `listFactsPageBodies`

- Failing source: [src/commands/doctor/checks/facts-pages.ts:25](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/facts-pages.ts#L25).
- Entry/entries: `facts_undated_lines`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native live facts page body/segmented/head read exists; preserve bounded 65536-character semantics and source ordering.
- `listFactsPageBodies`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs:380](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs#L380); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs:139](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_pages.rs#L139).
- Captured statement/member fingerprint(s): `6cd2b3bddb5c775405214bae517ce86a2cb625f1476092793d57e97621f255f3` ×1.

<a id="c175"></a>
#### 175 — B: `countSecretsByRule`

- Failing source: [src/core/secret-store/store.ts:188](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/secret-store/store.ts#L188).
- Entry/entries: `secret_store`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native per-rule distinct entries/occurrences, optional source, ordered rule; shared SQL helper naming is not served exposure.
- `countSecretsByRule`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/secret_store.rs:924](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/secret_store.rs#L924); NAPI [rust/crates/gbrain-napi/src/families/secret_store.rs:105](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/secret_store.rs#L105).
- Captured statement/member fingerprint(s): `e20ca03a8dbccc7a8ad44d6a5c67dde0a634866eadd3e3149a8db94de2f0f697` ×1.

<a id="c176"></a>
#### 176 — B: `listSecretKeysInUse`

- Failing source: [src/core/secret-store/store.ts:209](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/secret-store/store.ts#L209).
- Entry/entries: `secret_store`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native per key_id,key_host entry counts, sorted pair; preserve key fingerprints only in output, no secret plaintext.
- `listSecretKeysInUse`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/secret_store.rs:961](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/secret_store.rs#L961); NAPI [rust/crates/gbrain-napi/src/families/secret_store.rs:127](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/secret_store.rs#L127).
- Captured statement/member fingerprint(s): `a701846857db4fa3b282cafdf9e10d79e8420dda933bcb75c45548f0bb40b321` ×1.

<a id="c177"></a>
#### 177 — B: `countUnreferencedSecretEntries`

- Failing source: [src/core/secret-store/store.ts:355](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/secret-store/store.ts#L355).
- Entry/entries: `secret_store`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native no-occurrence secret-entry count; real secret store exists, not an absent-domain zero.
- `countUnreferencedSecretEntries`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/secret_store.rs:1186](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/secret_store.rs#L1186); NAPI [rust/crates/gbrain-napi/src/families/secret_store.rs:206](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/secret_store.rs#L206).
- Captured statement/member fingerprint(s): `612455c78afb30ff3496f1bcab610d21e7eeb9cf3235ea2e70345d965b58c3c3` ×1.

<a id="c178"></a>
#### 178 — A: `listFenceCandidateRecords`

- Failing source: [src/core/fence-repair/census-store.ts:125](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/fence-repair/census-store.ts#L125).
- Entry/entries: `fence_integrity`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served candidate-part checkpoint read joins current source incarnation and fingerprint order; preserve explicit empty sourceIds semantics.
- `listFenceCandidateRecords`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-checkpoints.ts:13](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-checkpoints.ts#L13).
- Captured statement/member fingerprint(s): `3d4e3903fa9a8df757f0dd99c66a5df6bca810c78536e5a76538d5a39d026d3c` ×1.

<a id="c179"></a>
#### 179 — B: `countPagesHiddenByPrefix`

- Failing source: [src/commands/doctor/checks/calibration.ts:194](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/calibration.ts#L194).
- Entry/entries: `search_mode`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native per-pattern count includes chunks, live/unarchived/projected/unquarantined/unpinned eligibility and nested retired-atoms special case. Run four patterns preserving original aggregate meaning and source scope; SQL arm retains original one statement.
- `countPagesHiddenByPrefix`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/cli_reads/doctor_search.rs:209](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/cli_reads/doctor_search.rs#L209); NAPI [rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs:80](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs#L80).
- Captured statement/member fingerprint(s): `5e109a33a88c1dc49f5d8a5470a1573a6f1dc35a3af1306cfafd084959ad1cf2` ×1.

<a id="c180"></a>
#### 180 — A: `readCycleLocks`

- Failing source: [src/commands/doctor/checks/queue-jobs.ts:475](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/queue-jobs.ts#L475).
- Entry/entries: `orphaned_private_queue`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served all lock rows include db_now, ttl_expires_at,last_refreshed_at,acquired_at. Filter id prefix and alive OR recent-refresh(100s) using store clock; compute epoch ms, not host wall-clock approximation.
- `readCycleLocks`: served; admission `READ`; adapter [src/core/rust-engine/store-members/c1-carry-reads.ts:62](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/c1-carry-reads.ts#L62).
- Captured statement/member fingerprint(s): `ec8e5caa40398a544100602e1075c9466107a65fd63922a9398fb2407d1f40c9` ×1.

<a id="c181"></a>
#### 181 — B: `listJunkEntityHubs`

- Failing source: [src/commands/doctor/checks/graph-embedding.ts:481](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/graph-embedding.ts#L481).
- Entry/entries: `graph_signals_coverage`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Native exact junk-hub link/chunk/entity predicate exists; preserve both directions UNION ALL and row thresholds. Not countPagesHiddenByPrefix.
- `listJunkEntityHubs`: **not served**; not registered; not admitted; native [rust/crates/gbrain-store/src/link_queries/site_reads.rs:293](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-store/src/link_queries/site_reads.rs#L293); NAPI [rust/crates/gbrain-napi/src/families/link_queries.rs:190](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/rust/crates/gbrain-napi/src/families/link_queries.rs#L190).
- Captured statement/member fingerprint(s): `ac70e7890e071d3922cb1002a396fe1509fda662718772a7bdc3989deabb24cb` ×1.

<a id="c182"></a>
#### 182 — A: `hasColumn`

- Failing source: [src/commands/doctor/checks/graph-embedding.ts:158](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/graph-embedding.ts#L158).
- Entry/entries: `graph_signals_coverage`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served mapped pages.last_retrieved_at existence probe; after it succeeds continue retrieval/pricing/cold-start checks, not conclude brainstorm healthy from column presence.
- `hasColumn`: served; admission `READ`; adapter [src/core/rust-engine/store-members/eval-harness-reads.ts:41](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/eval-harness-reads.ts#L41).
- Captured statement/member fingerprint(s): `25bfc388b4f85c0c8516af3455cd26267ad8957331c92f1bcd5dd97d4c644f37` ×1.

<a id="c183"></a>
#### 183 — A: `readDoctorSources`, `listSourceRecords`

- Failing source: [src/commands/doctor/checks/routing-federation.ts:48](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/routing-federation.ts#L48).
- Entry/entries: `graph_signals_coverage`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Use all_ids excluding default; includes archived. Downstream routing rules must still inspect each source config/read scope.
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- `listSourceRecords`: served; admission `READ`; adapter [src/core/rust-engine/store-members/cli-reads-import.ts:14](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/cli-reads-import.ts#L14).
- Captured statement/member fingerprint(s): `6be5dd65ee12538b88372480a99030bbbf720450cc658680526fcad64c10290f` ×1.

<a id="c184"></a>
#### 184 — A: `listOauthClients`

- Failing source: [src/commands/doctor/checks/routing-federation.ts:197](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/routing-federation.ts#L197).
- Entry/entries: `graph_signals_coverage`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Served whole client rows include auth method and secret hash and include deleted clients, as original query does; project only diagnostic fields. Active-only client read would miss deleted malformed rows. Never print hashes.
- `listOauthClients`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:8](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L8).
- Captured statement/member fingerprint(s): `197d88e88f6babe5d8d3b1c31abf2c3a3f9e24785b41f6e7c6fdcd0e35a2f7da` ×1.

<a id="c185"></a>
#### 185 — A: `listOauthClients`, `readDoctorSources`

- Failing source: [src/commands/doctor/checks/routing-federation.ts:265](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/commands/doctor/checks/routing-federation.ts#L265).
- Entry/entries: `graph_signals_coverage`; **1 event(s)**; intercepted `executeRaw` ×1.
- Mapping: Compose nondeleted clients' federated_read occurrences against ALL source ids including archived, keep duplicate grants and ORDER client_id,grant_id. Existing listDanglingOAuthClients checks bound_source_id, NOT federated_read, so is not an equivalent replacement.
- `listOauthClients`: served; admission `READ`; adapter [src/core/rust-engine/store-members/oauth-client-reads.ts:8](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/oauth-client-reads.ts#L8).
- `readDoctorSources`: served; admission `READ`; adapter [src/core/rust-engine/store-members/doctor-sources-producers6a.ts:73](https://github.com/garrytan/gbrain/blob/16960f75734f24195749ce864f87d55f2884d991/src/core/rust-engine/store-members/doctor-sources-producers6a.ts#L73).
- Captured statement/member fingerprint(s): `9ab19d3a7f3817985518b76d257d81d9e8515f3752752f3df67631e2dac7daab` ×1.

## Completion and validation

Exact set/count validation passed: all 117 refusing entries, all IDs 001–185 once, all 210 captured payloads/multiplicities, 12 propagated exceptions, 105 returned refusing entries, six all-ok masks, declared-tier totals and synchronous-proxy comparison. A alternatives were checked as served **and READ-admitted**. Every B name was checked as unserved with real native and NAPI source locations. Guard conclusions distinguish direct recorded observations from unexecuted conditional paths. The machine-readable checks are in `/var/tmp/c1/054/inventory-validation.json`; native location scan and exposure snapshot are working evidence, not independent parity tests.

No repository source/tests were edited, no harness or test was rerun for mapping, and no owner-brain or external operation was performed. Final verification: `git --no-optional-locks status --porcelain` was empty; staged and unstaged diff checks both returned 0; HEAD remained `16960f75734f24195749ce864f87d55f2884d991` on `vorflux/c1-carry`.

## Additional real CLI selection checks

After the independent-entry inventory, the main agent ran `doctor --only <name> --budget-ms 0 --json` for the 12 propagated entries and the two RLS entries on the new isolated Rust home. All returned exit 0. The 12 propagated entries reported `Not run: the database checks stopped early`, not successful diagnostic results. The two RLS checks returned generic warnings. These selected runs therefore do not independently reproduce the entry exceptions and must not be reported as successful repairs or direct CLI exception confirmation. Plain unmodified doctor remains the direct exit-1/fallback reproduction.

## Decision requested

A: Approve only the first-blocker checkpoint-read slice (recommended), or authorize a new full doctor parity design. The small slice changes approximately 8–15 production lines plus 100–200 test lines, preserves SQL-engine statements exactly, and requires no Rust or protected admission edits. It does not make whole doctor healthy. The full port is directionally 10–25K production lines plus 10–30K test lines, requires both Rust and protected admission work, and needs decisions for SQL-specific applicability and missing domains before any implementation. No code is approved. After scope selection, the required real gstack autoplan still precedes code.
