INPUT: eng 6ad08f89b58e05ab736e018fa6966d3355ee42d1338ff5b1377a4c515ef0a3d1
DRAFT: none
# Rust setup and recall: engineering plan review

## Approach
Rust setup still asks for SQL, and remote recall refuses a visibility check. Use existing typed reads only where they preserve the SQL result. Keep the existing checkpoint and fact policies. Replace neither the SQL path nor the queue checks.

Plan only, no draft against bbda503ef301680334bc86307831a17ae973bcad. OpenAI API reviewer; exact model and cross-family coverage unknown. Vorflux with Capy review-voice profile. No LLM step. Outside terms, licences or rights: none found. No UI or DX review applies.

## Design and important details

### Binding refinement: EMBER-c1-049
In src/core/shared-skills/migration.ts:110, use lacksRawSql from src/core/engine-capabilities.ts:141. Preserve SQL bytes otherwise. Use listAllSources for IDs and readSourceState for current state. Return only nonarchived { id, incarnation, local_path } rows in ASCII ID order. Do not use locale sorting. No new Rust member is necessary. Stop for DECISION before adding one.

Test selected 0.53.0 first on a fresh initRust database (src/commands/init-rust.ts:26). Separate the empty case from a real nonempty source with a nonempty incarnation and local_path. Compare each identity and root with stored values before masking. Reuse the same fixture path across engines. Compare complete ordered reports on all three arms except generated IDs and timestamps. Require REVERT-RED at enumeration, not in a setup hook, then GATE with the fix restored.

Full init on carry alone still expects the earlier queue 0.11.0 stop. After the fix, refresh a separate evidence probe with carry, queue, journal and https://github.com/garrytan/gbrain/pull/11505. List completed migration versions from fresh full init, including explicit evidence for 0.53.0 or its absence. Do not merge into carry.

### Scope challenge and review facts
The useful outcome is a durable setup record and readable facts under the caller's actual permissions. Process success alone proves neither. The implementation section starts with a numbered test, not the required thesis. Use the four sentences above there. No new service, store, switch or public interface is necessary. A shared SQL fallback would hide unsupported behavior.

Premise | Claim | Receipt | Verdict
---|---|---|---
Setup | Enumeration requests raw SQL | src/core/shared-skills/migration.ts:110 | confirmed
Identity | Source state carries incarnation and path | src/core/engine-sql/write-misc.ts:15 | confirmed
Recall | Several reads share the refusal | src/core/rust-engine/store-members/pool-pairs.ts:17 | confirmed
Full init | Earlier queue stop on this branch | plan-active.md:14 | supplied, not independently reproduced

REALITY: premise-table pass unverified=1 Runtime observation supplied; queue check exists src/core/minions/submission-authority.ts:387
REALITY: already-done pass Pinned local tree still requires raw SQL; no remote fetch in read-only review src/core/shared-skills/migration.ts:110
REALITY: surface-check pass Database-only Rust init and selected migration documented src/commands/init-rust.ts:33 src/commands/apply-migrations.ts:216
REALITY: binding-decisions pass Preserve SQL and existing guard boundaries per supplied owner record plan-active.md:17
REALITY: numbers pass Embed cutoff is an owner instruction, not a measured size plan-active.md:36
REALITY: deferred-asks pass Full init remains required after queue integration; exit semantics belong to issue 11697 plan-active.md:14
REALITY: pr-count n/a No PR authorized plan-active.md:17
REALITY: transaction-semantics finding Separate reads can combine different source generations src/core/engine-sql/write-misc.ts:15
REALITY: recall finding SQL applies caller visibility per pool src/core/engine-sql/facts-trust.ts:87
REALITY: units pass State reads scale with listed source count src/core/engine.ts:1433
REALITY: perf-table n/a No latency claim; slot admission precedes tuple filtering rust/crates/gbrain-store/src/facts/recall.rs:318

### Architecture and what already exists
Setup: local host → SQL unchanged OR Rust list IDs → current state → existing policy → inventory → checkpoint.
Recall: MCP → slot read → caller and source policy → lineage check → typed store → ordered rows.

A list-only adapter lacks incarnation. A list plus state adapter can reconstruct the SQL projection without changing Rust. Use the list for IDs only. Read incarnation, archive flag and nullable local_path together. A source can move or be recreated between calls. Pairing the old path with the new incarnation can associate an inventory with the wrong checkout. Reject missing or invalid state before persisting success. Exclude archived state. Preserve the default-only path fallback. Do not catch SQL failures to select Rust.

### Code quality and access boundaries
The refusal lives in poolArgs, not listSlotRows. Removing it globally enables other operations, including listPoolEntityPairs and listPooledFactRows. Restrict support to the slot member. Follow the visibility comparison in src/core/rust-engine/store-members/facts.ts:278. Refuse unrepresented member or grant widening. Keep provenance, trust, flagged-row and lineage checks. An explicit empty source list means no rows, not the default source (src/core/engine-sql/facts-trust.ts:77). Compare CLI and MCP only for facts both can read. No new network endpoint or authorization mechanism.

### Test plan, failure modes and rescue
- First show the selected 0.53.0 subprocess fails at enumeration, not the earlier jobs check. Reopen the isolated store. Require the real default incarnation, complete migration record, no_pages inventory and no host work. Never prewrite completion. Report the 0.11.0 failure separately. After the queue change arrives, require the same record from fresh init without a selected rerun. Exit zero alone is insufficient: https://github.com/garrytan/gbrain/issues/11697.
- Compare sorted active IDs, archived exclusions, changed path and incarnation, null or failed state, and a failed policy read. Require noncompletion on uncertainty. Rootless content must request export, not create a repository. Dry run must not persist a checkpoint.
- Seed a visible slot and private, unrelated-source, flagged and ended controls. Check scoped dimensions, tuple matching, empty scope, ordering and unsupported caller/lineage refusal. Check another pool member still refuses world-only reads.
- Compare MCP get per row, including decoded content and envelope. Compare CLI remember and recall without reordering. List exact generated ID and timestamp paths. Change a UUID-like text value and require a mismatch. Record every other difference with a failing test.
- Map guarded writes on the unchanged probe. Require a failing test for each owned typed port and retain the refusal for unsupported writes. Inspect embed sweep against the owner's approximate 30-line cutoff. Otherwise document the affected command, failure and working import alternative in rust/README.md.
- Verify actual named test execution on PGLite+Rust, PG17+Rust and PG16+Rust. Separate failed, blocked and unrun checks. Reserve full verification and census for the instructed final head.

### Performance and delivery
At ten times the source count, expect ten times the state calls for the same active share. Avoid unbounded fan-out. Do not call the slot store once per tuple. No benchmark claim.

NOT in scope: queue or journal fixes, exit behavior, search guard changes, copying PR 11505, Rust source edits, or merge. No scope expansion or owner override. Keep one writer; use the probe only for reads. No new diagram replaces existing documentation. No unresolved product decisions. The remaining gap is full fresh-init evidence after queue integration.

Completion summary / review log: one lean native plan review, two correctness findings and one prose finding. No repository changes, tests, external publication or gate action. Host spend unknown. PLAN_REALITY rows supplied for the coordinator; no separate helper check or decision search under the reviewer-only command restriction. Handoff to the existing autoplan run. Learning: verify the persisted source identity, not just the process exit.

```gstack-findings
{"id":"F1","severity":"High","title":"Separate source reads can bind a stale checkout to a new incarnation","file":"src/core/shared-skills/migration.ts","line":110,"fix":"Use list IDs only. Take path, incarnation and archive state together from readSourceState. Test recreation, disappearance and failed reads before any success checkpoint."}
{"id":"F2","severity":"High","title":"Removing the shared world-only refusal would enable untested pool reads","file":"src/core/rust-engine/store-members/pool-pairs.ts","line":17,"fix":"Limit support to listSlotRows and representable caller visibility. Test a sibling refusal, explicit empty scope, grant widening and lineage refusal alongside positive MCP results."}
{"id":"F3","severity":"Low","title":"The implementation section lacks its plain-English thesis","file":"plan-active.md","line":20,"fix":"Open the section with the four Approach sentences before the existing items."}
```
