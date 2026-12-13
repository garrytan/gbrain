# Doctor SQL guard reachability — read-only investigation

Pinned checkout: `/code/garrytan/gbrain`, branch `vorflux/c1-carry`, HEAD `16960f75734f24195749ce864f87d55f2884d991`.

Scope: source reading and inspection of supplied JSONL only. No harness/test execution, no engine/database/brain access, no repository edits, no external actions. `git --no-optional-locks status --porcelain` and `git diff --name-only` were empty. This notes file is the only investigation file written.

## Result

The supplied 192-entry runtime inventory contains **three additional caught guard refusals that the member proxy does not record**:

1. `schema_version` → `schema_missing_tables` → `sqlEngineKind(..., 'schema missing-tables check')`.
2. `timeline_history` → nested `WAVE_CHECKS` → `writer_version` → `requireLegacyPart5Sql(..., 'recentWriterVersions')`.
3. `search_mode` → `synopsis_tier_coverage` → `requireLegacyPart5Sql(..., 'readSynopsisTierSources')`.

Correction to the brief: `writer_version` is not a standalone registry entry, but it **does execute inside one of the 192 entries**, because `timeline_history` explicitly runs every `registration: 'wave'` check. Its guard warning is present in the authoritative recorded output.

The supplied data still has 210 proxy-recorded events (207 `executeRaw`, 2 `listIdentityDecisions`, 1 `transaction`). These three guard failures are separate: **213 observed refusal occurrences across those two evidence channels**, not a replacement count of proxy events. All three affected entries already have proxy refusals, so this adds neither a new refusing-entry name nor an uncaught/propagated failure. These are results of the independently invoked entry inventory, not a claim that a normal ordered doctor reaches them before its earlier abort.

### Why the proxy misses them

- `src/core/engine-capabilities.ts:141-143`: `lacksRawSql` inspects a capability-set object and returns true when `raw_sql` is absent.
- `src/core/legacy-part5-surface.ts:6-7`: the guard calls `sqlEngineKind('rust', member)` directly.
- `src/core/sql-engine-kind.ts:22-24`: only `pglite`/`postgres` return; everything else throws `capabilityMissing('raw_sql', member)`.
- `src/core/rust-engine/errors.ts:20-25`: the resulting error has `code: engine_capability_missing`, reason `raw_sql`, and names the guarded step rather than `executeRaw`.
- `/var/tmp/c1/054/inventory-preserve-sync.ts:10`: the supplied recorder wraps engine method calls only. The free-function guards read `kind`/`capabilities` and throw without calling an engine method. They therefore appear in `checks[].message`, not the proxy refusal file.

## Confirmed runtime guards

| Registry entry / tier | Exact read-only chain and guard | Conditions | Catch and recorded outcome |
|---|---|---|---|
| `schema_version` / quick (included in standard) | `src/commands/doctor/registry.ts:309` → `src/commands/doctor/checks/schema-health.ts:267-270` → `src/core/schema-missing-tables.ts:88-92` → `sqlEngineKind(engine.kind, 'schema missing-tables check')` at **:92** | `engine.getConfig('version')` succeeds; its parsed version is not greater than `LATEST_VERSION` (helper :89-90). Rust kind always refuses. The preceding current-schema column probe has its own catch (:261-263), so its raw-SQL refusal does **not** prevent this guard. | `schema-health.ts:271-272` catches and calls `checkError`. Raw entries **line 69** records `schema_missing_tables`, `status: warn`, `fix_unavailable_reason: check_errored`, message `Could not check for tables the applied migrations created: This brain's engine does not support schema missing-tables check yet (it needs the raw_sql capability), so nothing ran.` No health field is added. Entry has 1 separate proxy refusal (the columns read). |
| `timeline_history` / standard; nested wave `writer_version` | `registry.ts:328` → `checks/graph-health.ts:294-312` → `runWaveChecks(engine, {only:'wave', ids:only, sourceIds:...})` at **:312** → `wave-checks.ts:276-281` → `checks/writer-version.ts:15-16` → guard **:16** | Entry/priority/`--only` selection includes `writer_version` (or no selection). No data, cutoff, or provider prerequisite: guard is the first function-body statement, before the check's `try` at :17. | Its own catch at :35-38 does **not** catch this guard. `wave-checks.ts:504-507` catches it and returns `writer_version`, `warn`, `details.health: unknown`; :510 classifies state `unknown`. Raw entries **line 88**, nested check, records `writer_version could not run: This brain's engine does not support recentWriterVersions yet (it needs the raw_sql capability), so nothing ran.. Health is unknown.` Entry has 34 separate proxy refusals. `core/persistence/writer-versions.ts:79` is a second guard in the helper but is **not reached**, because :16 already throws. |
| `search_mode` / standard | `registry.ts:443` → `checks/sync-search.ts:138-150` → `checks/synopsis-coverage.ts:16-19` → `core/synopsis-sweep.ts:52-53`, guard **:53** | Unconditional after entering the check and importing the helper: guard precedes mode config/kill switch (:54-55), the source query (:57), and the check's `configured`/embeddings-disabled early returns (`synopsis-coverage.ts:22-28`). An embedding-disabled fresh Rust brain still refuses here. | `synopsis-coverage.ts:60-61` catches with `checkError('synopsis_tier_coverage', 'check synopsis tier coverage', e)`. Raw entries **line 188** records warn / `check_errored`, message `Could not check synopsis tier coverage: This brain's engine does not support readSynopsisTierSources yet (it needs the raw_sql capability), so nothing ran.` No health field is added. Entry has 1 separate proxy refusal, later `hidden_by_search_policy`; that proves the guard did not stop the entry. |

`checkError` behavior: `src/commands/doctor/check-fix.ts:103-120` defaults status to `warn`; an unclassified access error gets `fix_unavailable_reason: 'check_errored'`. It does not rethrow capability errors or automatically attach `health: unknown`.

## Conditional source paths, not additional observed guard failures

### Embedding mismatch recipe — real read-only registry branch; not taken in supplied run

- `registry.ts:447` → `checks/sync-search.ts:243-267` → `checkEmbeddingWidthConsistency`.
- `checks/graph-embedding.ts:273-275`: file-plane embedding-disabled returns ok first; supplied raw `graph_signals_coverage` outcome says `Embeddings disabled — no active embedding width to reconcile.`
- To reach the guard: embeddings not explicitly disabled; gateway dimension/model resolution succeeds (:281-292); configured dimension finite and positive (:294); typed `readContentChunksEmbeddingDim` returns an existing vector column and non-null dims (:304-319); dimensions differ (:320).
- Guard: **`src/commands/doctor/checks/graph-embedding.ts:330`**, `sqlEngineKind(engine.kind, 'doctor embedding check')`, while constructing the mismatch recipe, not while executing it. It is therefore not a `--fix`-only path.
- The dimension helper is already typed: `core/embedding-dim-check.ts:135-148` → `engine.readChunkVectorColumn`; Rust store wrapper `core/rust-engine/store-members/embedding-catalog.ts:20-21` calls the native member.
- Catch: `graph-embedding.ts:346-348` converts the guard to `checkError('embedding_width_consistency', 'check embedding width', msg)` (warn / `check_errored`). No throw escapes.
- Classification: conditional/latent registry guard; not an observed refusal in this corpus, and no seeded mismatch was run.

### Stale-atom repair scan — shared read-only check path but blocked by earlier raw SQL on Rust

- Registry entry `malformed_path_pages` (`checks/local-audits.ts:384-392`) calls `computeAtomProvenanceDriftCheck` at :279-283. `WAVE_CHECKS` also references this check as `registration:'doctor.ts'` at `wave-checks.ts:349-353`.
- `checks/extraction-sync.ts:836-884` first runs the aggregate raw SQL; supplied output stops here with the `executeRaw` refusal. The optional unchanged-body probe at :891 also uses raw SQL (`checks/atom-body-recheck.ts:64-97`).
- Only if earlier probes succeed and adjusted `drifted >= 25` AND `drifted / total > 0.1` (:833-834, :920) does :922 call `countRetirableStaleAtoms` using `engine.listAllSources({includeArchived:true})` ids.
- `core/repair/stale-atoms.ts:127-128` calls `staleAtoms`; guard **:81** names `listStaleAtoms`.
- Catch: `checks/extraction-sync.ts:941-942` → warn, message `atom_provenance_drift check failed: <error>`, `details.health: unknown`.
- Classification: source-reachable read-only conditional guard, but unreachable on current real Rust flow because :836 refuses first. Do not add it to the observed three or count it as merely a dormant repair export.

### Orphaned-private-queue classifier — shared diagnostic path; earlier raw lock read masks it

- `registry.ts:445` → `checks/sync-search.ts:200-206` → `computeOrphanedPrivateQueueCheck`.
- `checks/queue-jobs.ts:468` reads typed `listPrivateQueueHealth`, then **:475-481** runs raw SQL over cycle locks. Supplied runtime stack stops at :475, regardless of whether the queue list is empty.
- If earlier reads succeeded, candidates must have zero healthy active jobs, waiting >0, non-null age above threshold (default 60 minutes; :463, :502-505), and not be possibly owned by a live cycle lock (:510-533). Classification is capped at 100 (:555-560).
- `queue-jobs.ts:560` calls `MinionQueue.classifyPrivateQueueForRecovery`, whose guard is **`core/minions/queue.ts:671`**, member `readPrivateQueueState`.
- Catch: `queue-jobs.ts:638-645` → warn, `Check could not run (<error>) — orphan detection is NOT covered this run`; no extra health field.
- Classification: read-only conditional guard, not observed/reached on current Rust execution. Other queue guards are not implied by importing this class.

## Explicitly evaluated exclusions

| Candidate | Why excluded from read-only guard inventory |
|---|---|
| Readiness `countWaitingJobs`, `core/readiness.ts:630` | It is in the probed worker tier, not the config-only `harnessWiringEntry` / `configReadiness` imported by doctor. More importantly :629 returns Rust's typed `listWaitingByQueue()` answer before the guard; a capability-stable Rust object cannot reach :630. |
| Consumer heartbeat, `core/persistence/consumer-heartbeat.ts:184/:238/:294` | Guard :184 is `probeLiveFullConsumer` (sync delegation), not the doctor-imported `listHostConsumers` (:157-161), which has no legacy guard and instead runs raw SQL. :238/:294 renew/delete are lifecycle writes. Doctor heartbeat/build-skew warnings do not prove these guards were reached. |
| Writer administration / helper, `core/persistence/administration.ts:329`, `writer-versions.ts:54/:79` | :329 is `writer_status` administration, not a registry entry; `listWriterVersions` belongs there. The writer-version diagnostic's earlier :16 guard prevents reaching helper :79. Only the earlier diagnostic guard is one observed occurrence. |
| `core/persistence/concept-rebuild.ts:308`, `effect-recovery-scan.ts:9`, `sync-delete-tombstones.ts:49`, `effect-journal.ts:260/:290`, `effects.ts:954`, `graduation-verify.ts:283` | These belong respectively to purge/cycle held-concept reporting, running recovery effects, purge tombstone selection, rearming/claiming effects, the effect worker, and migration verification. Registry checks read other diagnostics; imports of constants/pure helpers do not execute these functions. No additional read-only registry/wave invocation found. |
| `core/persistence/moved-pages.ts:259/:337/:343/:350/:404`, `core/repair/moved-pages.ts:195` | Moved-page evidence/repair and locked-pair verification. `checks/ghost-pages.ts:33` calls `core/ghost-pages.ts:314` read-only summary, not repair's move veto/read; its repair import is constants/formatting (:26). `maintenance-drift.ts:71` calls `liveFileDrift` (`persistence/drift-conflicts.ts:84`), not repair's `assessFileGoneDeletion`/`readMovedPage`. |
| `core/persistence/loop-fact-retirement.ts:199` | `closedLoopWithActiveFact` is `loops_close` retry logic. Wave check `checks/loop-facts.ts` calls `loopFactDrift` (:186-194), which has raw SQL but no guard. |
| Visibility repair guards, `core/repair/visibility.ts:92/:135/:152/:164/:184/:198/:257` | `checks/derived-visibility.ts:30-59` calls its own raw aggregates plus unguarded `worldFactsFromPrivateSources` (`visibility.ts:234-243`) and pure `aliasOnlyPagesSql`. It does not call guarded repair lineage/event/alias planners or fact-tightening write. |
| Atom restore, `core/repair/atoms-restore.ts:67/:84` | Wave `atom-retirements.ts:18-25` builds its own count SQL with pure `atomRetirementsSql`; it never calls guarded `restorableAtoms` or `keptCounts`. |
| Extractor repair, `core/repair/extractor-facts.ts:224` | Guard is in `extractorFactsRepair.plan`, not `classifyExtractorFacts` (:114-129). Wave `checks/extractor-facts.ts:15-16` calls the latter. It does not call the repair planner/mixed-version warning. |
| Private labels/open facts/secret spans/consolidation, `core/repair/private-labels.ts:119/:200/:329/:371/:383`, `open-facts.ts:114/:130`, `secret-spans.ts:154-202`, `consolidate-ties.ts:81` | Repair planners/apply functions. `repairForCheck` is imported by doctor for fix metadata and returns handler metadata, not `.plan()`/`.apply()` execution. Listing a repair command as a fix does not execute it. |
| Secret-store guards, `core/secret-store/store.ts` and `restore.ts` | `checks/secret-store.ts:48-54` invokes only `countsByRule`, `keysInUse`, `unreferencedEntryCount`. Their implementations at store :187-192/:208-211/:354-357 have raw SQL but no guard. Other store/restore exported guards are not reached by this check. |
| Queue `getStats` / family / attachment guards | Diagnostic queue health uses `readQueueHealthSignals` and `listWaitingByQueue` (`queue-jobs.ts:84/:112`), not `getStats` (`queue.ts:991`, guard :1024) or `queueFamilyStats` (`queue-families.ts:30`, only reached by getStats :1136). Attachment guards :2210/:2226 and reconcile/cancel/TTL/prune/timeout/parent/inbox guards are not invoked by the read-only check. Only classifier :671 has the latent diagnostic chain above. |
| `core/page-window/segmented.ts:325/:335` | `readPageViewDigest`/`writePageViewDigest` are reached through `markdownDigest`/`readViewLines` (:345/:362), used in `core/ops/get-page-body.ts:539/:542`, not registry/wave diagnostics. `facts-pages` imports a pure SQL prefix builder from `page-window/bounded-lead.ts`; segmented-tiling uses its own body-tiling probe. |
| `core/page-body/limits.ts:73` | `stageBatchBytes` is a staging/write helper. The wave segmented-storage check reads policy/blockers from this module but does not stage a page body. |
| Schema lint/sync guards, `core/schema-pack/lint-rules.ts:321`, `schema-pack/sync.ts:81` | Guarded DB-aware lint rule (`extractableEmptyCorpus`, :326-339) and schema sync prefix probe, not the schema-pack doctor checks' own SQL (`doctor/schema-pack-checks.ts:118` etc.). Loading an active pack or using file-plane lint does not execute this DB-aware rule. |
| `core/search/retrieval-coverage.ts:112` | `countEmbeddingHeld` is only called by search operation `core/ops/search.ts:436`, not doctor; disabled embeddings also return before its guard at :111. |
| `core/engine-sql/doctor-facts-trust.ts:33/:95`, `engine-sql/facts-purge.ts:394/:405` | Compatibility engine-object overload guards; callable raw-read argument does not enter them. No doctor check directly calls those guarded engine-object overloads. Do not infer a Rust path just from SQL-engine facade/helper imports. |
| RLS and RLS event-trigger warnings | Not guards. `schema-health.ts:129/:348` use global `db.getConnection`, whose `core/db.ts:536-542` throws `No database connection` when unset. Local catches :185-186/:377-378 discard the error and emit generic warn / `check_errored`. Supplied entries each show zero proxy refusals. |

## Hypotheses evaluated

- **Member-proxy events exhaust refusal inventory — rejected.** Three explicit named guard messages exist outside the proxy file.
- **Wave-only registration means outside the 192-entry inventory — rejected.** `timeline_history` invokes wave-only specs, and its raw recorded checks include writer_version.
- **All helper guards imported by doctor are reachable — rejected.** Named callers separate pure SQL builders/metadata and unguarded read summaries from repair/lifecycle/staging functions.
- **Stale-atoms/classifier guards are additional current Rust refusals — rejected for observed execution, retained as latent migration dependencies.** Earlier raw calls deterministically stop both paths in the supplied runtime.
- **Embedding mismatch guard is fix-only — rejected.** Recipe creation happens on a read-only mismatch branch. It was not observed because embeddings were disabled.
- **RLS zero-proxy warnings hide the same capability guards — rejected.** They use the unrelated global SQL connection and generic catches.

All claims above are source/static verification or observations in the pre-existing supplied JSONL; no new runtime reachability was manufactured.
