# Part6 capability proof batches

## Current ruling: Ember approved the capability split

6a contains 41 members across nine capabilities as one PR under the approximately 15K own-source cap. 6b contains 342 members across fifteen capabilities and follows 6a. Each piece builds on the Part 5 post-review head when Ember relays it. All dated estimates and allowance-based finish ranges below are withdrawn historical planning inputs, not current forecasts. Measure actual hours per member after the first two 6a capabilities before a new 6a/6b estimate. Run carbon and neon only after 6a source is final. Only 6a members enter 6a classification, each with member-specific DOMAIN_OF evidence; all 41 must have zero classification gaps. Each piece needs its own three-engine CI parity.

## Historical planning approach

We learned that the remaining candidate proof gap covers **383 members across 24 actual capabilities**.
You should use a **6a/6b capability split**, with **6a first**.
This continues the approved scope. It does not create another approval workflow.

The proposed 6a contains 41 members in nine capabilities. The proposed 6b contains 342 members in fifteen capabilities.
Each member needs populated PGLite, Postgres and Rust parity, or an exact typed stop with a current date pin and checked test.
A capability label, assembled adapter, test declaration or successful process exit does not meet this requirement.

Both split triggers apply under this planning model:

- Estimated new proof source alone is 15,150–27,810 lines. Tests remain separate from production source.
- The conditional full-scope finish is December 22, 2026–January 5, 2027 PST. This exceeds December 14 PST.
- The conditional 6a finish is December 11–12 PST. This is an estimate, not a commitment.

These ranges are engineering allowances, not measured throughput. No implementation or test execution occurred in this planning pass.

## Design and important details

### Evidence and denominator

The source snapshot is WIP `50552ad7f53682e82c582ee974338a3ee1a935ea`.
The parent merged master during this pass. All 2,422 checked source citations still match at `383319cfb4a196590b48374d4671f8d6bd0ccdcf`.
The manifest pin is `54af70ae424efb8de39f5063366a53c78c2689d4`.

The capability key comes from the composed `RUST_ENGINE_MEMBERS` map in `src/core/rust-engine/members.ts`.
Family maps override static entries. The composed map contains 2,255 entries; all 389 original candidate capability values match.
The batch split never infers capability from a filename or the audit's family label.
For example, `keyword_search` members live in `store-members/link-temporal.ts`, and `page_body` includes a member from `mention-pass.ts`.

| Set | Exact count | Meaning |
|---|---:|---|
| Candidate manifest6 set | 566 | Classification candidates, not all promised Part6 members |
| Original candidate declarations | 177 | Static declarations only; not blanket execution proof |
| Original candidate gaps | 389 | Input proof-map rows |
| Removed by existing selected proof | 6 | Four scenarios, 88 assertions, zero failures and zero Rust stops |
| Remaining candidate gaps | 383 | This plan and CSV, exactly once per member |
| Whole Part6 union | 669 | Broader promised/current callable denominator |
| Original union declarations / missing declarations | 270 / 399 | Static counts only |
| Union missing declarations after six promotions | 393 | 383 here plus ten outside this candidate set |
| Whole union outside this remaining set | 286 | Not covered by this batching plan's closure claim |

The six removed names are `advanceSourceCommit`, `readSourceLastCommit`, `findActiveAccessTokens`, `writeLinkRelationshipState`,
`applyLinkTemporalRows`, and `linkRelationshipKeysForOrigin`.
The existing receipt is `/var/tmp/part6-wip-six-execution.log`. The planner inspected it but did not rerun it.
The observed 15.28-second selected run measures only those four scenarios, not development speed for 383 members.

The ten outside-set missing declarations remain visible:
`addPersistenceCounters`, `countSearchVectorRows`, `listBeliefEventsForPurgeProbe`, `lockEffectGuard`, `readLiveAccessTokenScope`,
`releasePageEmbeddingLease`, `renewEffectClaim`, `renewPageEmbeddingLease`, `storeSegmentDerivationsIfLive`, and `takePageEmbeddingLease`.
Closing 383 does not close 566 or 669.

The original audit found 388 assembled adapters and one missing adapter.
After removing six proved members, **382 remaining members have assembled adapters; one lacks an adapter**.
That one is `expireAllOauthCredentials`. Its installed wrapper has a named `minion_queue` stop.
All 383 still lack closure verified by this planner.

### Capability batches and estimates

Production estimates below cover additional adapter, caller-policy or native corrections needed for proof.
Proof estimates cover additional test and proof-support source. Existing source and inherited source appear separately below.
No estimate authorizes a new storage feature or a Part5 implementation.

ETA model: one implementation owner, twelve productive hours per elapsed day, starting December 9 at 08:00 PST.
The model assumes existing fixtures and an exact-source addon are available. It assumes no new machine or parallel writer.
Calendar ranges include the other capability allowances in the model. They exclude unbounded dependency waits.
A later actual start shifts every date. Re-estimate from observed work after the first bounded capability proof.
The JSON retains arithmetic timestamps; the table rounds dates to avoid false precision.

| Part | Actual capability | Members | Additional production lines | Additional proof lines | Active owner-hours | Conditional finish, PST |
|---|---|---:|---:|---:|---:|---|
| 6a | `sources` | 10 | 0–120 | 300–550 | 4–8 | 2026-12-09–2026-12-10 |
| 6a | `chunks` | 2 | 0–40 | 70–130 | 1–2 | 2026-12-09–2026-12-10 |
| 6a | `links` | 10 | 0–160 | 350–650 | 4–8 | 2026-12-10–2026-12-10 |
| 6a | `access_control` | 6 | 0–160 | 240–450 | 4–8 | 2026-12-10–2026-12-11 |
| 6a | `takes` | 4 | 0–80 | 150–280 | 2–4 | 2026-12-10–2026-12-11 |
| 6a | `salience` | 1 | 0–30 | 50–100 | 1–2 | 2026-12-10–2026-12-12 |
| 6a | `telemetry` | 4 | 0–80 | 180–330 | 2–4 | 2026-12-10–2026-12-12 |
| 6a | `keyword_search` | 3 | 0–80 | 180–320 | 2–4 | 2026-12-11–2026-12-12 |
| 6a | `raw_sql` | 1 | 0–30 | 80–140 | 1–2 | 2026-12-11–2026-12-12 |
| 6b | `config` | 1 | 0–100 | 90–170 | 2–4 | 2026-12-11–2026-12-13 |
| 6b | `entity_identities` | 1 | 0–100 | 100–200 | 2–4 | 2026-12-11–2026-12-13 |
| 6b | `timeline` | 1 | 0–60 | 80–140 | 1–3 | 2026-12-11–2026-12-13 |
| 6b | `page_body` | 1 | 0–100 | 120–220 | 2–4 | 2026-12-11–2026-12-14 |
| 6b | `page_versions` | 4 | 0–160 | 220–420 | 3–6 | 2026-12-11–2026-12-14 |
| 6b | `embeddings` | 3 | 0–150 | 180–350 | 3–6 | 2026-12-12–2026-12-15 |
| 6b | `schema` | 1 | 0–120 | 100–180 | 2–4 | 2026-12-12–2026-12-15 |
| 6b | `eval_capture` | 1 | 0–100 | 100–200 | 2–4 | 2026-12-12–2026-12-15 |
| 6b | `ingest_log` | 1 | 0–100 | 100–200 | 2–4 | 2026-12-12–2026-12-16 |
| 6b | `facts` | 45 | 250–1,000 | 1,800–3,400 | 18–36 | 2026-12-14–2026-12-19 |
| 6b | `pages` | 77 | 400–1,400 | 3,000–5,400 | 28–56 | 2026-12-16–2026-12-23 |
| 6b | `minion_queue` | 77 | 100–700 | 2,300–4,400 | 22–44 | 2026-12-18–2026-12-27 |
| 6b | `persistence_journal` | 86 | 500–1,800 | 3,500–6,200 | 34–68 | 2026-12-21–2027-01-02 |
| 6b | `health` | 42 | 200–850 | 1,700–3,100 | 16–32 | 2026-12-22–2027-01-04 |
| 6b | `managed_persistence` | 1 | 0–100 | 160–280 | 3–6 | 2026-12-22–2027-01-05 |

**Exact sum: 41 + 342 = 383.** Each batch's full member list appears in the CSV and JSON.

### Proposed 6a and 6b boundary

**6a: sources, chunks, links, access_control, takes, salience, telemetry, keyword_search and raw_sql.**
These 41 members use bounded source, link, event and credential fixtures, plus existing option and catalog stops.
This boundary preserves the six-member proof as a prerequisite, not as six new gap closures.
It does not claim that all methods in these capability domains are ready.

**6b: config, entity_identities, timeline, page_body, page_versions, embeddings, schema, eval_capture, ingest_log, facts, pages,
minion_queue, persistence_journal, health and managed_persistence.**
These 342 members include larger state producers, transition tests, managed-mode cases and semantic mismatches.
6b depends on the existing typed producers and bounded 6a fixtures, not unfinished Part5 implementation work.

The 6a envelope is 0–780 additional production lines, 1,600–2,950 additional proof lines and 21–42 active owner-hours.
The 6b envelope is 1,450–6,840 additional production lines, 13,550–24,860 additional proof lines and 140–281 active owner-hours.
The split does not transfer missing proof into a claim that the deferred capability works.

### Source budget and attribution

The pinned A1 source account is `12b47fc6c91ee17d200c6ba1097ad3f5e0313f62` versus master comparison `218aff1c6688b2216416b151bf48beaa53259843`.
The parent's current A1 merge is newer. These are pinned historical counts, not fresh final-head ownership counts.

| Account | Added | Deleted | Interpretation |
|---|---:|---:|---|
| Historical `src/` + `rust/` directory count | 18,913 | 1,464 | Reproduced; includes some Rust tests and documentation |
| Embedded Rust tests | 4 | 2 | Inherited tests, never production |
| Embedded Rust documentation | 48 | 43 | Inherited documentation, not production source |
| Production-path candidates after those exclusions | 18,861 | 1,419 | Still not final shared attribution |
| Historical inherited directory account | 14,882 | 509 | Supplied prior per-line inheritance result |
| Inherited account after test/document exclusions | 14,830 | 464 | Preserves the same residual |
| Provisional own residual | 4,031 | 955 | Not a certified Part6-only source total |
| Existing top-level test directory diff | 7,063 | 0 | Ownership unassigned; reserve all additions conservatively |
| All known test paths, including Rust tests | 7,067 | 2 | Separate from production |

New production estimates total 1,450–7,620 lines. New proof estimates total 15,150–27,810 lines.
Using the entire provisional residual gives 5,481–11,651 own production additions, before final attribution.
Including known residual deletions gives 6,436–12,606 production line changes. Neither estimate counts tests as production.

Ember's source-plus-proof split trigger is a separate planning check, not a rewrite of the production-only 15K cap.
Conservatively reserving all 7,063 existing test additions gives 27,694–46,524 combined added lines for the full continuation.
The equivalent 6a envelope is 12,694–14,824 combined added lines.
If the comparison counts additions plus deletions, 6a becomes 13,649–15,779 before new deletions.
Thus the upper 6a estimate does not guarantee the combined 15K trigger under a churn-based interpretation.
Final attribution must separate shared source, inherited source, existing proofs and new proofs before any cap claim.
The isolated jobs figure of 3,434+/32- is not the whole Part6 budget and is not added again here.

### Shared Part5 ownership

Exactly 36 remaining members have both Part5 and Part6 manifest atoms.
For 35 members, Part6 owns only `src/core/rust-engine/member-access.ts` policy entries.
All 35 belong to this plan's `minion_queue` batch.
Thirty-three have Part5.10 implementations. `listAdminClientRows` belongs to Part5.5; `readLiveAccessTokenRows` belongs to Part5.7.

Those rows use existing implementations or preserve their exact inherited named stops.
A missing Part5 implementation stays a dependency gap. This continuation does not implement or repair Part5 to make the row pass.
Proof must exercise the Part6 read/write admission policy, including transaction ownership where applicable.
Do not change the recorded `readJobInbox` WRITE classification merely because its name begins with “read”.

The remaining mixed member is `listPagePurgeTombstones`.
Its Part6.7 atoms include public contract, SQL-engine plumbing, Rust classification, owner IPC and proof registration.
Its shared Part5.1a policy role does not make this member policy-only.
The CSV lists all 36 mixed rows and their exact ownership. The JSON retains every manifest6 atom.
Preserve inherited native definitions; source presence alone does not authorize their deletion.

### Updated proof flow and exact stop contract

Keep the existing public member signatures and persisted records. This plan proposes no schema migration or new public API.
Use the existing SQL function as the semantic oracle and the existing Rust adapter/native path as the tested implementation.
Source changes stay at the listed adapter, native target or caller-policy boundary when a focused proof exposes a defect.
Do not add another broad engine facade or duplicate SQL.

Each populated fixture must have a matching row and a nonmatching control.
Use typed writers and returned identifiers. Compare exact semantic fields, selected identities, state transitions and untouched rows.
For read-only schema inventories, use a real initialized schema and compare the complete contract result.
For no-op or lock adapters, prove the state or transaction invariant. A `void` return proves no lock behavior.

The existing refusal API is `capabilityMissing(capability, member, outcome, stop?)` in `src/core/rust-engine/errors.ts`.
It returns `code: 'engine_capability_missing'`, `reason: capability`, and a `detail` naming member, capability, outcome and written state.
A `KnownStop` adds `owner` and `due` to the message and detail.
`refuseMember` can append a parenthetical condition to the member label. Assert that full label.

A qualifying stop test uses valid populated input and reaches the target member.
It checks exact code, reason, detail, owner/date when present, and unchanged state when the result claims nothing was written.
An upstream setup refusal, invalid arguments, generic raw-SQL error or static string match does not close the target member.
Use a plain test with explicit engine arms when SQL succeeds but Rust stops.
Keep a successful option case when only one valid option is refused.

Date pins remain member-specific. A planning date is not a stop expiry extension.
The supplied proof map has no verified current expiry for these 383 rows.
The historical `receipt-stops.ts` and `question-stops.ts` entries are patterns, not reusable current dates.
A missing or expired member pin remains a gap until the existing authorized pin and its date check are supplied.
Do not manufacture a new due date or move a deadline to fit this plan.
The unrelated swap override expires at `2026-12-14T08:00:00.000Z`, which is December 14 at 00:00 PST.
It is not a member-stop deadline or permission to extend one.

The proof record must retain these fields per member:
`member`, `capability`, `manifest6_atoms`, `ownership`, `head`, `addon_source_pin`, `engine_modes`, `fixture`, `test_case`,
`expected_outcome`, `assertion_location`, `log`, and, for a stop, `exact_error`, `owner`, `due`, and `date_check`.
The attached JSON is a plan ledger, not this future execution receipt.
Every remaining row therefore keeps `closure_verified: false`.

### Specific semantic boundaries

- `expireAllOauthCredentials`: preserve and test the existing installed wrapper stop; native symbol presence does not prove a served adapter.
- `manualLinkStore`: the factory succeeds. Ordinary Rust stops at nested `manualStatements`; do not report a factory refusal.
- `readFactSnapshots`: prove unlocked snapshots and the valid locked-option stop separately.
- Three `keyword_search` members: prove the supported path and exact unsupported-language conditions. Do not add CJK support.
- `listBudgetOwners`: the empty result is not the populated spend-owner stop. Use a qualifying owner fixture.
- `clearPageChildOrphans`: zero orphans does not prove the populated orphan behavior or refusal.
- `listTrustColumns`: compare the complete SQL inventory. Rust's fixed subset is not equal by definition.
- `readCatalogSchemaVersion`: SQL reads `config.version`; Rust reads `info.schema_version`. Do not silently equate different version domains.
- Managed-sync fixtures that lift the hold prove only that test mode. Ordinary Rust still needs its own exact outcome.
- Keep the notifier's existing 1,000-row-window stress case intact. Use small two-source fixtures for added member proofs.

### Component scope and verification by capability

The JSON contains every contract, adapter, SQL oracle and caller citation from the original member map.
The following scopes name the exact existing components, not implementation tasks.
New proof paths are proposed below; they do not exist because this pass writes planning documents only.

**`sources` — 10 members, 6a.**

Typed source creation, configuration, archive and file fixtures. Prove share/update lock ownership, not a void return.

- Existing adapter scope: `src/core/rust-engine/store-members/cli-sources.ts`, `src/core/rust-engine/store-members/doctor-facts-trust.ts`, `src/core/rust-engine/store-members/doctor-sources.ts`.
- Proof target: `test/engine-parity/part6-sources-proof.test.ts`. Exact unequal-outcome cases use `test/part6-sources-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed source/file producer; source lock transaction semantics.

**`chunks` — 2 members, 6a.**

Create two sources; set different chunker versions; verify round trips, missing-source behavior and isolation.

- Existing adapter scope: `src/core/rust-engine/store-members/import-members.ts`.
- Proof target: `test/engine-parity/part6-chunks-proof.test.ts`. Exact unequal-outcome cases use `test/part6-chunks-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed source producer.

**`links` — 10 members, 6a.**

Reuse the six-member temporal proof. Populate live, stale, private and deleted targets; verify transition keys and exact counts.

- Existing adapter scope: `src/core/rust-engine/store-members/cli-reads-import.ts`, `src/core/rust-engine/store-members/link-queries.ts`, `src/core/rust-engine/store-members/link-temporal.ts`, `src/core/rust-engine/store-members/twin-merge.ts`.
- Proof target: `test/engine-parity/part6-links-proof.test.ts`. Exact unequal-outcome cases use `test/part6-links-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`, `test/engine-parity/other-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: 50552ad7 six-member temporal proof; existing typed page/link producers.

**`access_control` — 6 members, 6a.**

Use real OAuth clients, reader keys and narrowing history. Preserve remote access-control stops; do not widen permissions.

- Existing adapter scope: `src/core/rust-engine/store-members/doctor-acc.ts`, `src/core/rust-engine/store-members/graduation-drain.ts`, `src/core/rust-engine/store-members/repair-applies.ts`.
- Proof target: `test/engine-parity/part6-access-control-proof.test.ts`. Exact unequal-outcome cases use `test/part6-access-control-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`, `test/engine-parity/managed-sync-pass-on-rust.test.ts`. Donors do not prove the target member.
- Dependencies: Existing Part5 OAuth/access producers; exact remote gates remain intact.

**`takes` — 4 members, 6a.**

Create takes with distinct trust, weights and fences. Assert selected identities and negative controls.

- Existing adapter scope: `src/core/rust-engine/store-members/takes-reads.ts`.
- Proof target: `test/engine-parity/part6-takes-proof.test.ts`. Exact unequal-outcome cases use `test/part6-takes-stops.test.ts`.
- Fixture donors: `test/engine-parity/fact-preimages-direct.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`salience` — 1 members, 6a.**

Create zero-weight and nonzero-weight pages with and without takes. Assert the exact count.

- Existing adapter scope: `src/core/rust-engine/store-members/takes-reads.ts`.
- Proof target: `test/engine-parity/part6-salience-proof.test.ts`. Exact unequal-outcome cases use `test/part6-salience-stops.test.ts`.
- Fixture donors: `test/engine-parity/fact-preimages-direct.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`telemetry` — 4 members, 6a.**

Write usage and volunteer events through typed producers. Assert source/time boundaries, retention and unaffected events.

- Existing adapter scope: `src/core/rust-engine/store-members/telemetry.ts`, `src/core/rust-engine/store-members/volunteer-events.ts`.
- Proof target: `test/engine-parity/part6-telemetry-proof.test.ts`. Exact unequal-outcome cases use `test/part6-telemetry-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`keyword_search` — 3 members, 6a.**

Prove supported-language behavior and exact valid-option stops. Keep CJK outside this cut. Do not port a new tokenizer.

- Existing adapter scope: `src/core/rust-engine/store-members/link-temporal.ts`.
- Proof target: `test/engine-parity/part6-keyword-search-proof.test.ts`. Exact unequal-outcome cases use `test/part6-keyword-search-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`raw_sql` — 1 members, 6a.**

Call listCatalogForeignKeys on populated engines. SQL returns catalog rows; Rust must emit the exact existing member stop.

- Existing adapter scope: `src/core/rust-engine/store-members/graduation-catalog.ts`.
- Proof target: `test/engine-parity/part6-raw-sql-proof.test.ts`. Exact unequal-outcome cases use `test/part6-raw-sql-stops.test.ts`.
- Fixture donors: `test/engine-parity/harness.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`config` — 1 members, 6b.**

Exercise lockContentDriftState with a persisted key and competing transaction. Keep existing content-drift semantics.

- Existing adapter scope: `src/core/rust-engine/store-members/embed-stale-work.ts`.
- Proof target: `test/engine-parity/part6-config-proof.test.ts`. Exact unequal-outcome cases use `test/part6-config-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`entity_identities` — 1 members, 6b.**

Create real canonical twins across sources. Compare exact canonical identities; retain unrelated twins.

- Existing adapter scope: `src/core/rust-engine/store-members/entity-identities.ts`.
- Proof target: `test/engine-parity/part6-entity-identities-proof.test.ts`. Exact unequal-outcome cases use `test/part6-entity-identities-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`timeline` — 1 members, 6b.**

Create matching and nonmatching timeline rows. Verify newest matching id and missing selector behavior.

- Existing adapter scope: `src/core/rust-engine/store-members/timeline.ts`.
- Proof target: `test/engine-parity/part6-timeline-proof.test.ts`. Exact unequal-outcome cases use `test/part6-timeline-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`page_body` — 1 members, 6b.**

Use the real segmented-body producer. Verify sealed and unsealed states without inventing a raw Rust writer.

- Existing adapter scope: `src/core/rust-engine/store-members/mention-pass.ts`.
- Proof target: `test/engine-parity/part6-page-body-proof.test.ts`. Exact unequal-outcome cases use `test/part6-page-body-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`page_versions` — 4 members, 6b.**

Create page versions with cutoff boundaries and live/deleted controls. Verify overwrite selection and whole selected version rows.

- Existing adapter scope: `src/core/rust-engine/store-members/versions.ts`.
- Proof target: `test/engine-parity/part6-page-versions-proof.test.ts`. Exact unequal-outcome cases use `test/part6-page-versions-stops.test.ts`.
- Fixture donors: `test/engine-parity/managed-sync-pass-on-rust.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`embeddings` — 3 members, 6b.**

Populate typed chunk vectors and column metadata. Assert counts and exact column types; no shape-only inventory proof.

- Existing adapter scope: `src/core/rust-engine/store-members/embedding-catalog.ts`.
- Proof target: `test/engine-parity/part6-embeddings-proof.test.ts`. Exact unequal-outcome cases use `test/part6-embeddings-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`schema` — 1 members, 6b.**

Resolve config.version versus store schema_version by the public contract. Preserve the difference or use a checked stop; never normalize it away.

- Existing adapter scope: `src/core/rust-engine/store-members/graduation-catalog.ts`.
- Proof target: `test/engine-parity/part6-schema-proof.test.ts`. Exact unequal-outcome cases use `test/part6-schema-stops.test.ts`.
- Fixture donors: `test/engine-parity/harness.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`eval_capture` — 1 members, 6b.**

Create calibration profile and gate rows. Compare source-scoped health fields and missing-profile controls without paid calls.

- Existing adapter scope: `src/core/rust-engine/store-members/calibration-profiles.ts`.
- Proof target: `test/engine-parity/part6-eval-capture-proof.test.ts`. Exact unequal-outcome cases use `test/part6-eval-capture-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`ingest_log` — 1 members, 6b.**

Produce actual writer contention records. Verify grouping and time bounds; an empty log is not proof.

- Existing adapter scope: `src/core/rust-engine/store-members/doctor-facts-trust.ts`.
- Proof target: `test/engine-parity/part6-ingest-log-proof.test.ts`. Exact unequal-outcome cases use `test/part6-ingest-log-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing typed producer for this capability; preserve public signature and SQL oracle.

**`facts` — 45 members, 6b.**

Populate facts, withdrawals, purges, trust rules, relink outcomes and twins. Compare semantic snapshots and unchanged neighboring rows.

- Existing adapter scope: `src/core/rust-engine/store-members/doctor-facts-trust.ts`, `src/core/rust-engine/store-members/doctor-persistence.ts`, `src/core/rust-engine/store-members/embedding-catalog.ts`, `src/core/rust-engine/store-members/fact-relink-attempts.ts`, `src/core/rust-engine/store-members/facts-conversation.ts`, `src/core/rust-engine/store-members/facts-cycle.ts`, `src/core/rust-engine/store-members/facts-doctor.ts`, `src/core/rust-engine/store-members/facts-purge.ts`, `src/core/rust-engine/store-members/facts-recall.ts`, `src/core/rust-engine/store-members/facts-remember.ts`, `src/core/rust-engine/store-members/facts-repair.ts`, `src/core/rust-engine/store-members/facts-trust-reads.ts`, `src/core/rust-engine/store-members/facts-write-path.ts`, `src/core/rust-engine/store-members/fence-projection.ts`, `src/core/rust-engine/store-members/memory-mutation-reads.ts`, `src/core/rust-engine/store-members/page-purge-sweep.ts`, `src/core/rust-engine/store-members/page-purge.ts`, `src/core/rust-engine/store-members/repair-bookkeeping.ts`, `src/core/rust-engine/store-members/trust-write-gate.ts`, `src/core/rust-engine/store-members/twin-merge.ts`, `src/core/rust-engine/store-members/withdrawal-commit.ts`.
- Proof target: `test/engine-parity/part6-facts-proof.test.ts`. Exact unequal-outcome cases use `test/part6-facts-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-card-option-reads.test.ts`, `test/engine-parity/entity-read-a2-contracts.test.ts`, `test/engine-parity/fact-preimages-direct.test.ts`, `test/engine-parity/managed-sync-pass-on-rust.test.ts`, `test/engine-parity/page-purge-sweep-direct.test.ts`. Donors do not prove the target member.
- Dependencies: Existing fact/purge/withdrawal producers; listPagePurgeTombstones Part6.7 plumbing retained.

**`pages` — 77 members, 6b.**

Populate mention state, aliases, origins, concept holds, repair scans and twin moves. Exercise page/source/privacy boundaries and transactional locks.

- Existing adapter scope: `src/core/rust-engine/store-members/cli-entities.ts`, `src/core/rust-engine/store-members/cli-reads-import.ts`, `src/core/rust-engine/store-members/concept-rebuild.ts`, `src/core/rust-engine/store-members/doctor-facts-trust.ts`, `src/core/rust-engine/store-members/memory-mutation-reads.ts`, `src/core/rust-engine/store-members/mention-pass.ts`, `src/core/rust-engine/store-members/repair-page-reads.ts`, `src/core/rust-engine/store-members/repair-page-scans.ts`, `src/core/rust-engine/store-members/repair-plan-scans.ts`, `src/core/rust-engine/store-members/sources.ts`, `src/core/rust-engine/store-members/sweep-reads.ts`, `src/core/rust-engine/store-members/twin-merge.ts`.
- Proof target: `test/engine-parity/part6-pages-proof.test.ts`. Exact unequal-outcome cases use `test/part6-pages-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`, `test/engine-parity/fact-preimages-direct.test.ts`, `test/engine-parity/managed-sync-pass-on-rust.test.ts`. Donors do not prove the target member.
- Dependencies: Existing page/link/source producers; mention and concept state producers; no dependency on unfinished Part5 implementations.

**`minion_queue` — 77 members, 6b.**

Use the existing Part5 jobs producer. Verify queue transitions, leases, parents, attachments, OAuth and authority. The 35 policy-only names do not authorize Part5 changes.

- Existing adapter scope: `src/core/rust-engine/store-members/jobs-access-tokens.ts`, `src/core/rust-engine/store-members/jobs-checks.ts`, `src/core/rust-engine/store-members/jobs-client-grants.ts`, `src/core/rust-engine/store-members/jobs-health.ts`, `src/core/rust-engine/store-members/jobs-oauth-clients.ts`, `src/core/rust-engine/store-members/jobs-queue.ts`, `src/core/rust-engine/store-members/jobs-status.ts`, `src/core/rust-engine/store-members/jobs.ts`.
- Proof target: `test/engine-parity/part6-minion-queue-proof.test.ts`. Exact unequal-outcome cases use `test/part6-minion-queue-stops.test.ts`.
- Fixture donors: `test/engine-parity/credential-grant-writes.test.ts`, `test/engine-parity/jobs.test.ts`. Donors do not prove the target member.
- Dependencies: Exact Part5 implementation availability or inherited named stop; 35 member-access-only rows; 6a sources and access-control fixtures; parent/lease transition fixtures.

**`persistence_journal` — 86 members, 6b.**

Populate request, effect, marker, checkpoint, generation and managed-sync state. Separate ordinary Rust from lifted-hold test mode.

- Existing adapter scope: `src/core/rust-engine/store-members/derived-generations.ts`, `src/core/rust-engine/store-members/doctor-brain.ts`, `src/core/rust-engine/store-members/doctor-persistence.ts`, `src/core/rust-engine/store-members/doctor-terminal.ts`, `src/core/rust-engine/store-members/effect-scans.ts`, `src/core/rust-engine/store-members/facts-backstop.ts`, `src/core/rust-engine/store-members/graduation-drain.ts`, `src/core/rust-engine/store-members/managed-sync-orphans.ts`, `src/core/rust-engine/store-members/notifier.ts`, `src/core/rust-engine/store-members/op-checkpoint.ts`, `src/core/rust-engine/store-members/repair-bookkeeping.ts`, `src/core/rust-engine/store-members/sync-hold-store.ts`, `src/core/rust-engine/store-members/sync-run-reads.ts`, `src/core/rust-engine/store-members/sync-status-reads.ts`.
- Proof target: `test/engine-parity/part6-persistence-journal-proof.test.ts`. Exact unequal-outcome cases use `test/part6-persistence-journal-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`, `test/engine-parity/fact-preimages-direct.test.ts`, `test/engine-parity/managed-sync-pass-on-rust.test.ts`, `test/engine-parity/notifier.test.ts`, `test/engine-parity/op-checkpoint.test.ts`. Donors do not prove the target member.
- Dependencies: Existing request/effect/checkpoint producers; jobs producer and marker fixtures; Managed-mode fixtures must not change ordinary capability reporting.

**`health` — 42 members, 6b.**

Derive health reports from populated facts, pages, requests and effects. Assert exact inventories and rollups, not empty-brain constants.

- Existing adapter scope: `src/core/rust-engine/store-members/doctor-brain.ts`, `src/core/rust-engine/store-members/doctor-derived.ts`, `src/core/rust-engine/store-members/doctor-facts-trust.ts`, `src/core/rust-engine/store-members/doctor-search.ts`, `src/core/rust-engine/store-members/doctor-tallies.ts`.
- Proof target: `test/engine-parity/part6-health-proof.test.ts`. Exact unequal-outcome cases use `test/part6-health-stops.test.ts`.
- Fixture donors: `test/engine-parity/entity-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Populated pages, facts, embeddings and persistence fixtures; own exact catalog oracle.

**`managed_persistence` — 1 members, 6b.**

Call manualLinkStore then its real nested method. Ordinary Rust stops at manualStatements; factory success alone proves no managed behavior.

- Existing adapter scope: `src/core/rust-engine/store-members/manual-links.ts`.
- Proof target: `test/engine-parity/part6-managed-persistence-proof.test.ts`. Exact unequal-outcome cases use `test/part6-managed-persistence-stops.test.ts`.
- Fixture donors: `test/engine-parity/other-read-a2-contracts.test.ts`. Donors do not prove the target member.
- Dependencies: Existing managed hold; links fixture; separately labeled hold-lifted harness.

### Focused verification and cut criteria

- Use PGLite, safe Postgres with the required locale, and an addon built from the exact source pin.
- Require Rust presence. A skipped or missing addon cannot produce a complete proof receipt.
- Keep literal `methods` arrays for calls each arm actually makes. Verify the target did not stop before its assertion.
- Check the touched proof files and relevant coverage/tally guards. Do not run the full compiler or full suite for this planning document.
- Preserve existing SQL golden values, source-isolation rules and privacy gates. A weaker assertion cannot resolve a mismatch.
- Register future proof files with the existing parity coverage, Postgres arm list and both Rust tally mechanisms.
- Keep ordinary and managed Rust results separate. Do not infer capability-wide readiness from these member batches.
- Retain full member identities in the ledger. A moved member changes its part, not the 383 denominator.

A 6a cut requires all 41 assigned members to have qualifying proof or a current checked stop.
It also requires dependency-closed source attribution and a measured production-only count within the standing cap.
Apply the combined source/proof trigger separately. If churn is the budget basis, include deletions explicitly.
At December 13 at 12:00 PST, move any capability without complete qualifying evidence to 6b; do not split a capability to improve counts.
Use the same rule earlier if the measured 6a source/proof envelope exceeds approximately 15K or the forecast passes December 14 PST.
This is a planning cut checkpoint, not a new member-stop expiry.

Retain the original 6a/6b assignment in the plan ledger when recording a revised cut.
Report revised member totals and moved capability names together. Never call deferred or expired-stop members complete.
If an unsafe or Part5-only dependency prevents a closed cut, keep that capability out of 6a rather than implementing Part5.

### Plan validation and limits

The CSV has 383 distinct members, assigned exactly once. The 24 capability counts sum to 383.
The 6a and 6b member sets are disjoint and contain 41 and 342 names.
The planner verified 2,422 source citations and all original 389 composed capability values with zero mismatches.
The planner inspected the existing six-member proof receipt. No new runtime coverage is claimed.

No repository source, tests, index, database, compiler, CI, commit or push changed in this pass.
Only requested planning files and scratch planning scripts were written.
No UI change applies. No design handoff is needed.

The gstack installation check returned `gstack: fail claude` because the current Claude skills are absent.
Codex skills passed. Infrastructure report 8665 records this result.
No gstack workflow ran. This requested read-only continuation document does not reopen approval.

### Companion artifacts

- Exact member CSV: `/code/.plans/part6-successor/capability-proof-batches.csv`.
- Full data and citations: `/code/.plans/part6-successor/capability-proof-batches.json`.
- Source audit: `/code/.plans/part6-successor/manifest389-proof-map.json`.
- Candidate denominator: `/code/.plans/part6-successor/manifest-owned-evidence.json`.
- Whole Part6 denominator: `/code/.plans/part6-successor/manifest-part6-gaps.json`.
