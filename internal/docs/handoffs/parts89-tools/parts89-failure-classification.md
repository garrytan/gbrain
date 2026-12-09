# Canonical owned parity failure classification

Snapshot: 135 completed files; last appended `effect-claim-upkeep.test.ts` on cut94.

**TL;DR:** 35 files exit green; 86 fail only missing tally registration; 13 files have32 named failing scenarios;1 more has a real worse-than-pin29/1 vs30/0. Missing rows are not runtime failures, but remain red registration gates. Do not repin away the worse result.

## Findings and minimum safe next action

| ID / cut | Confirmed result | Exact ownership / next action |
|---|---|---|
| 82-cjk | Observed 4 named failures: OR alternative, quoted phrase, page window, hybrid OR-fallback. Earlier independent CJK diagnosis exists; do not duplicate a fix. This classification inspected the original failure log, not new replay evidence after the parent containment. | {"test": "8.2", "adapter": "8.2", "native": "not allocated by manifest; existing master helper"} Keep parent CJK containment and its existing focused evidence; do not report original 7/0 partial tally as full file equality. Native semantic port needs explicit scope. |
| 85-alias-byte-order | Only the mixed-case/non-ASCII byte-order case fails, on PostgreSQL. readAliases ORDER BY a.alias_norm, a.source_id, a.rank, a.slug at read-enrichment.ts:380 has no COLLATE "C". PostgreSQL returns linguistic order (ábc before alpha, Zulu last) and ab before a-c, whereas test requires byte order. First 5 privacy/trust cases equal. | {"test": "8.5", "source": "8.2 (src/core/search/read-enrichment.ts)", "adapter_resolveAliases": "5.1i"} Route to8.2 source owner: explicitly enforce the existing byte-order contract in all text order keys; preserve numeric rank precedence and rerun only the failing case/file. Do not change privacy expectations or database collation. |
| 85-count-pages-caught-refusal | MCP case passes its returned-value assertions, but unchanged harness detects executeRaw@src/core/sources-not-readable.ts caught once. assertUnscopedReadReachesPages executes raw SQL at52, then catch{} return at61-63. Empty unscoped remote list_pages triggers it; Rust does not implement raw_sql. Direct count and handler cases pass. | {"test": "8.5", "source": "8.4 (src/core/sources-not-readable.ts)"} Route source-read reachability to8.4; migrate the exact bounded check to an owned typed read or retain a named terminal refusal. Do not add a swallow pin/exclusion or silently return a clean miss. |
| 85-labelled-version-policy | 4 cases fail: carol/dana general reads and carol/dana version lists, already with lineage off. Remote get_versions returns engine_capability_missing instead of version count. versions.ts getVersions calls takeOptions with only sourceId/sourceIds/limit/includeBody, omitting excludePrivate; takeOptions rejects true/object unknown options. All get_versions calls therefore refuse before policy evaluation. listVersionTrustTiers exists and is not the demonstrated cause. | {"test": "8.5", "source_getVersions": "8.1 (store-members/versions.ts var:getVersions)", "related_listVersionTrustTiers": "5.8; not the demonstrated first refusal"} Keep refusal; coordinate8.1 version-policy support with8.5 callers/tests. Do not merely accept/ignore excludePrivate without implementing live/snapshot readers, lineage, reason and hidden-page semantics. Other labelled-only floor files are registration-only, not privacy assertion failures. |
| 85-belief-purge-caller-migration | 5 belief cases and2 e2e cases fail PGLite declaredButNotCalled, NOT Rust data assertions. Production belief/purge.ts still issues raw SQL directly although typed member implementations and inventory entries exist. E.g sourceHasBeliefEvents:55-57 does not call hasBeliefEvents; redactPurgedKeys:101-107 does not call redactPurgedBeliefKeys; redactCarryingFields:116+ bypasses list/read/rewrite/rechain/register members. Full delete_page case logs accepted executeRaw(raw_sql) stop, so its pass is not purge equality. Cut92 same whole-fact-purge caller logs29equal/1stop against30/0 pin. First raw-SQL location of92 is not present in its log: sourceHasBeliefEvents and bumpPurgeEpoch are confirmed reachable raw sites, not proven first stack frames. | {"test_belief": "8.5", "test_e2e": "8.6", "test_sites": "9.2", "source_belief_purge": "5.1a (whole src/core/belief/purge.ts)", "source_fact_purge": "5.1a (whole src/core/facts/purge.ts)", "source_hasBeliefEvents_postgres": "5.1i", "native_ledger_members": "5.1a for detailed ledger;7.3 for hasBeliefEvents/registerPurgeRedaction"} Restore the owned Part5 caller migration before claiming8.5/8.6/9.2 complete; detailed missing-member lists are in case diagnostics. Keep all declared methods and30/0 gate until actual callers use implementations. Do not delete declarations, loosen pins or report typed-stop cases as completed purges. |
| 85-mention-coverage-shape | All6 failures happen on PGLite: actual equals expected plus pending_sources ([default] or [default,other]); pending_pages, state, notices and privacy-sensitive slugs/counts in shown assertions match. Source defines pending_sources?:string[] at41 and returns deduplicated degraded sources at117-124. No Rust comparison occurs for these failed scenarios. | {"test": "8.5", "source": "6.1 (src/core/mentions/coverage.ts)"} Ask6.1/8.5 to reconcile exact expected response shape against intended current coverage contract; if additive field is intended, assert it explicitly in expected literals. Preserve private-page checks and counts. Do not remove the field just for parity. |
| 85-retention-breaker-branch | Last case passes its page-state assertions then fails PGLite declaredButNotCalled:[listExpiredPageIds]. purgeDeletedPagesCoordinated now sets breakerAllowed to exact previewed set even empty; purgeExpired derives deleteOnly and takes its raw SELECT...FOR UPDATE approved branch at677, so approved ?? tx.listExpiredPageIds never invokes fallback. Not evidence of wrong deletion; Rust scenario not reached. | {"test": "8.5", "source": "7.3 (src/core/persistence/purge-deleted.ts)", "missing_member": "5.1g (listExpiredPageIds)"} Preserve bulk-purge breaker. Owner7.3 should type the preview-bound candidate recheck if promised, or owner8.5 correct declaration for this caller while keeping explicit member coverage in existing expiry-reads case. Never set allowBulkPurge merely to make this method run. |
| 87-readonly-isolation-regression | markTransactionReadOnly allowed after a read now runs SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY. PGLite raises25001 before attempted write, rather than allowing read-only mark then write25006. First-parent diff of6aea53b8107248d091034f171be1456416479b93 proves it replaced SET TRANSACTION READ ONLY while preserving function name/comment. Snapshot isolation and read-only marking are distinct contracts;13 other cases pass. | {"test": "8.7", "source": "5.9 (src/core/engine-sql/git-gap-census.ts)", "member_contract": "8.3 (markTransactionReadOnly)"} Owner5.9/8.3 separate census snapshot initialization from reusable read-only marker; restore marker semantics rather than weaken test or discard census consistency. Targeted failing case plus census snapshot check suffices next. |
| 92-search-candidate-caller | Prefix gathering case catches executeRaw(raw_sql), but expects named pages/listQuestionCandidatePages row62 stop. retrieveEvidence:211 selects candidates using raw SQL instead of typed listQuestionCandidatePages; next laundered-answer query is also raw. Four earlier scenarios pass. | {"test": "9.2", "source": "8.5 (src/core/questions/refresh.ts and listQuestionCandidatePages)"} Restore8.5 typed candidate caller, preserving named stop if support not available; audit the immediately following raw query before promising full refresh. Do not change expected stop to generic executeRaw or weaken named-stop gate. |
| 93-recall-query-legacy-gate | Owner-fact case and3 matrix cases differ because recall query skips rankFactsByQuestion on !raw_sql. ops/facts.ts:437 includes !lacksRawSql(ctx.engine), so Rust falls back to newest; SQL uses relevance, adds relevance1.1/facts_degraded, and returns no facts for unrelated queries. Matrix Rust returns readable newest facts for unrelated queries. Same raw-sql gate exists on05ec8436a9 baseline. Observed delta is query relevance/metadata, not proof of unauthorized facts leaking. | {"tests": "9.3", "source": "7.2 (src/core/ops/facts.ts)", "relevance_pool": "5.1f"} Route to7.2 source owner: do not key typed relevance availability to raw_sql; use the intended typed candidate path and preserve explicit refusal on unsupported arms. Leave9.3 full equality tests intact. |
| 93-facts-arm-raw-caller | Source-conversation case directly proves listFactSourcePages returns correct source list yet applyFactSourcePages returns[]. Caller at514 still executes raw SELECT facts JOIN pages and catch at549 returns original results, bypassing typed member. Matrix members-page case catches executeRaw@facts-arm.ts5times (harness detects it); readableEntityPages at273-280 and source-page lookup are concrete raw sites, but matrix log does not disambiguate which subpath. facts-arm.ts is byte-identical05ec baseline. | {"tests": "9.3", "source": "7.2 (src/core/search/facts-arm.ts)"} Restore7.2 caller migration to typed reads, including listFactSourcePages; preserve capability refusal propagation. Do not remove fixture expectations, add catch pins or present no added result as a legitimate miss. |

## Exact non-registration failing scenarios

### 82 search-cjk.test.ts (runtime_assertion; test owner8.2)
- engine parity: CJK keyword search > a CJK query with OR matches either alternative on every keyword member
- engine parity: CJK keyword search > a quoted CJK phrase stays one required term, and the OR fallback never relaxes it
- engine parity: CJK keyword search > a CJK page window holds one row per page however many chunks the first page matches
- engine parity: CJK keyword search > keyless hybridSearch ranks a CJK OR-fallback query the same on every arm
Log: `/var/tmp/parts89-successor/parity-82-search-cjk.test.ts.log`

### 85 alias-trust.test.ts (runtime_assertion; test owner8.5)
- engine parity: resolveAliases under the trust floor, the flagged-page filter and excludePrivate > resolveAliases lists mixed-case and non-ASCII aliases, and the pages of one alias, in byte order
Log: `/var/tmp/parts89-successor/parity-85-alias-trust.test.ts.log`

### 85 belief-purge-ledger.test.ts (runtime_assertion; test owner8.5)
- engine parity: the belief-ledger steps of a purge > redactPurgedKeys clears the recorded values of the claim's fact and take events and of the page lifetimes' events, once
- engine parity: the belief-ledger steps of a purge > redactCarryingFields writes the marker into each recorded field that quotes the claim, registers it, and leaves the rest
- engine parity: the belief-ledger steps of a purge > registerLiveCarriers registers the live fact, take and link fields that quote the claim
- engine parity: the belief-ledger steps of a purge > pageLifetimesOf and pagePurgeClaims list a page's lifetimes, live claims, version fence claims and lifetime events
- engine parity: the belief-ledger steps of a purge > derivedStreamSlugs, the preimage check and registerVersionCarriers read the same rows
Log: `/var/tmp/parts89-successor/parity-85-belief-purge-ledger.test.ts.log`

### 85 count-pages-untrusted.test.ts (runtime_assertion; test owner8.5)
- engine parity: page counts under a remote read policy > MCP: get_stats by, get_backlinks with a type and an empty list_pages answer a remote caller byte for byte
Log: `/var/tmp/parts89-successor/parity-85-count-pages-untrusted.test.ts.log`

### 85 labelled-only-reads.test.ts (runtime_assertion; test owner8.5)
- engine parity: remote page reads of a labelled-only member and of an ordinary member > carol-example: get_page, search, list_pages, get_backlinks and get_versions answer the same on every engine, lineage off and on
- engine parity: remote page reads of a labelled-only member and of an ordinary member > dana-example: get_page, search, list_pages, get_backlinks and get_versions answer the same on every engine, lineage off and on
- engine parity: the version list of a labelled-only member and of an ordinary member > carol-example: get_versions lists a version by its own readers, the live page's rules and (lineage on) its origins
- engine parity: the version list of a labelled-only member and of an ordinary member > dana-example: get_versions lists a version by its own readers, the live page's rules and (lineage on) its origins
Log: `/var/tmp/parts89-successor/parity-85-labelled-only-reads.test.ts.log`

### 85 mention-coverage.test.ts (runtime_assertion; test owner8.5)
- engine parity: mention-index coverage > readMentionCoverage before any pass counts every live page of each listed source as pending, and is disabled when mention linking is off
- engine parity: mention-index coverage > recountMentionIndexStatus on a source with no status row writes nothing, and coverage is unchanged
- engine parity: mention-index coverage > a private page counts in the live-page count and the written-since count exactly like any live page
- engine parity: mention-index coverage > a world-only remote caller gets the same paged backlinks as a local one, minus the private referrer, and coverage over the pages it may read
- engine parity: mention-index coverage > the entity card carries the coverage on a linkable type and type_not_linkable on another, and a miss carries it too
- engine parity: mention-index coverage > get_backlinks with group page returns the coverage of the entity source and emits its notice
Log: `/var/tmp/parts89-successor/parity-85-mention-coverage.test.ts.log`

### 85 retention-purge.test.ts (runtime_assertion; test owner8.5)
- engine parity: the retention purge bookkeeping > a retention purge of an unmanaged brain removes the expired tombstones and keeps the parked origin and the downgrade
Log: `/var/tmp/parts89-successor/parity-85-retention-purge.test.ts.log`

### 86 fact-purge-receipt-e2e.test.ts (runtime_assertion; test owner8.6)
- engine parity: the receipt of a whole fact purge > purge_fact on a brain where the claim reaches facts, takes, proposals, an inline and a segmented page gives the same receipt
- engine parity: the receipt of a whole fact purge > purge_fact on a brain where the claim reaches facts, takes, proposals, an inline and a segmented page and the belief ledger gives the same receipt
Log: `/var/tmp/parts89-successor/parity-86-fact-purge-receipt-e2e.test.ts.log`

### 87 transaction-settings.test.ts (runtime_assertion; test owner8.7)
- engine parity: transaction-local settings > a write after markTransactionReadOnly refuses with read_only_sql_transaction and leaves nothing
Log: `/var/tmp/parts89-successor/parity-87-transaction-settings.test.ts.log`

### 92 facts-purge-sites.test.ts (worse_than_pin; test owner9.2)
- error: [rust arm] test/engine-parity/facts-purge-sites.test.ts: 29 equal and 1 stopped, but rust-tally.tsv pins 30 equal and 0 stopped. A case that PGLite answers now stops on a typed refusal on Rust. Fix the member, or, when the change is intended, run bun test/engine-parity/rust-tally.ts --write
Log: `/var/tmp/parts89-successor/parity-92-facts-purge-sites.test.ts.log`

### 92 search-caller-refusals.test.ts (runtime_assertion; test owner9.2)
- engine parity: search-caller reads that stopped a user command on Rust > gbrain questions refresh of a slug-prefix pin gathers the prefix-anchored pages first
Log: `/var/tmp/parts89-successor/parity-92-search-caller-refusals.test.ts.log`

### 93 owner-fact-reads.test.ts (runtime_assertion; test owner9.3)
- engine parity: the brain owner's remote fact reads judge each fact by its source page > owner fact reads: recall, entity and get_page give the remote owner the facts of the pages it may read, never one from a page derived from another member's origin
Log: `/var/tmp/parts89-successor/parity-93-owner-fact-reads.test.ts.log`

### 93 refusal-swallows-lane4.test.ts (runtime_assertion; test owner9.3)
- engine parity: the lane 4 refusal-swallow reads > the facts arm adds a matched fact's source conversation, never the fact's own entity page or a note
Log: `/var/tmp/parts89-successor/parity-93-refusal-swallows-lane4.test.ts.log`

### 93 remote-access-matrix.test.ts (runtime_assertion; test owner9.3)
- engine parity: remote read-access matrix over MCP > page reads (members): get_page, search, query, list_pages and find_pages show each caller only the pages it may read
- engine parity: remote read-access matrix over MCP > recall query: the page arm returns only pages the caller may read, the same pages on every engine
- engine parity: remote read-access matrix over MCP > page reads (owner): get_page, search, query, list_pages and find_pages show each caller only the pages it may read
- engine parity: remote read-access matrix over MCP > edge and fact reads (owner): get_tags, get_links, get_backlinks, get_timeline and recall show each caller only what it may read
Log: `/var/tmp/parts89-successor/parity-93-remote-access-matrix.test.ts.log`

## Scope and completeness

| Cut | Owned by manifest | Present on cut | Completed | Pending present |
|---|---:|---:|---:|---:|
| 81 | 12 | 12 | 12 | 0 |
| 82 | 25 | 25 | 25 | 0 |
| 83 | 27 | 27 | 0 | 27 |
| 84 | 25 | 1 | 1 | 0 |
| 85 | 53 | 36 | 36 | 0 |
| 86 | 15 | 15 | 15 | 0 |
| 87 | 59 | 8 | 8 | 0 |
| 91 | 1 | 1 | 1 | 0 |
| 92 | 8 | 8 | 8 | 0 |
| 93 | 21 | 21 | 21 | 0 |
| 94 | 44 | 44 | 8 | 36 |

Cut94 first8 complete files are registration-only: admin-http3/0, admin-unowned-http8/0, bench-save-repro3/0, bound-write3/0, caller-typed-reads8/0, cli-capabilities2/0, core-page-member-reads3/1 (includes accepted typed stop), effect-claim-upkeep2/0. No94 runtime failure is established yet; do not call pending cases green. Held94 remains4dd0af4b641e6d70fbe682122a923d971d47fa2c.

Cut93 is complete:3 genuine failing files /6 named failures,18 registration-only files. The three are owner-fact-reads1, refusal-swallows-lane4 1, remote-access-matrix4.

Cut85 labelled-access-allowed, labelled-only-floor-stops, labelled-only-floors and labelled-only-for are registration-only; only labelled-only-reads has shown runtime assertions.

Absent owned files are not test failures, not coverage, and not authority to expand fixture506. JSON records exact absent and pending paths.

## Hypotheses evaluated

- **All nonzero files are runtime failures — discarded.** Most failures are exactly one afterAll missing-tally-row error, with all named cases passing; separated per file in rows.
- **All nonzero files are only missing registration — discarded.** 13 files contain32 distinct named failing scenarios;1 additional file is29/1 vs30/0 worse-than-pin.
- **Privacy85 means access-policy data leaks — not supported by shown failures.** alias is PostgreSQL order; count-pages is swallowed source guard refusal; labelled-only is getVersions refusing excludePrivate. Preserve privacy checks; these logs do not demonstrate returned unauthorized pages.
- **Belief/fact-purge typed member implementation returns wrong data — not demonstrated; direct caller bypass accepted.** PGLite declaredButNotCalled fails before Rust; production source retains direct SQL even while registered typed implementations exist.
- **Mention coverage count/privacy regression — discarded for6 shown failures.** Exact diff is additive pending_sources, not counts/slugs; assertions stop on PGLite.
- **Retention deleted wrong tombstone — discarded for observed failure.** page-state assertions pass before declaredButNotCalled; preview-bound breaker selects a different branch.
- **Read-only test timing or Rust addon issue — discarded.** PGLite25001 identifies exact changed SQL. git first-parent diff independently proves marker now changes isolation after a query.
- **92 worse tally can safely be repinned as registration — discarded.** Existing pin30/0; named accepted raw_sql stop converts supported caller into unsupported29/1.
- **93 recall metadata differs because privacy policies return different rows — discarded as primary cause.** Explicit raw_sql gate selects newest instead of relevance on Rust; current source and05ec agree on gate.
- **93 source-page member is unimplemented — discarded.** Direct listFactSourcePages output matches expected sources; caller still uses raw SQL and catches failure.
- **A stale addon explains the sweep — not supported.** Work brief guarantees exact source addons; read addon93/94 receipts bind sourceDigest==engineBuild. Main may alter TS heads, so logs remain snapshots, not evidence of replay at later heads.

## Evidence limitations

- No app/CLI/DB/network/tests/build/reviews ran for this analysis. Only existing logs and source/git objects read; only scratch ledger written.
-32 is distinct named failed scenarios, not raw duplicated `(fail)` log lines or the number of assertions.
- First raw-SQL site in92 purge and the precise subpath of93 matrix facts-arm refusal are not logged; do not overstate those stack frames.
- Registration rows retain measured stopped counts; accepted typed stops are not completed behavior equality.
- Full per-file rows, exact cases, measured tallies, stop names, log hashes, pending and absent paths: `/code/.plans/parts89-failure-classification.json`.
