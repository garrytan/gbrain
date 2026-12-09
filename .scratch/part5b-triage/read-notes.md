# Read/search/code audit — 96 assigned members

## Result

- Classified all 96 exactly once: 47 A, 12 B, 36 C, 1 D, 0 unresolved. 12 existing named audit stops, 84 remaining; 0 newly carried.
- No builds/tests, source edits, PR/Slack messages, commits, or external mutations. Only requested scratch analysis artifacts plus helper scripts were written.
- This is static source evidence, not executed behavior. Current master is 8c0b5c12a9f811c8eca1035b396b59d9e6ef72b2; audit PR11311 is 51fe4d369b51d9c2c51132bb19cc2054925260bb. Original source is historical b8820dcf10524cd0e27a5f38de3e4b07009617f4 (provided src/rust snapshot, not a git checkout).
- Every row includes a current entry/caller/raw equivalent where identified, original-only implementation spans labelled historical, and audit gates separately. Shared parsed.json `current` means audit PR11311, NOT master. We mapped function coordinates back to master before output.

## C1 blockers first

1. External prerequisite: current init has no fresh `--rust` route. src/commands/init.ts:57-63 parses Supabase/PGLite; :128 preserves existing Rust only; :206-207 selects PGLite for fresh local init. A/c1 flags are conditional local product debt after proper Rust init, not evidence fresh Rust currently works.
2. External prerequisite: all remote tool dispatch on Rust hits src/mcp/dispatch.ts:1024 -> src/mcp/engine-access-refusal.ts:14-25 `access_control`. This Part6 prerequisite is not an exact member stop for each missing read. Do not report MCP core verbs as reachable now.
3. `c1=true` means one of import/search/query/get/remember/recall has a conditional path to this debt; Doctor is absent from the historical fresh proof. Sync is explicitly named at original-fresh-proof.ts:453,466, but assigned sync rows are delete/rename lookups; the fixture only adds a source and edits kayak.md (:467), so those lookup branches remain c1=false. It does not mean the seven tiny Markdown fixtures exercise every size/flag/privacy branch. There are 22 such rows. Exact search CLI alias is included (src/cli/main.ts:365; cli/command-route.ts:25); containing Part8.2 file ownership does not defer existing core search debt. Named two-pass `listSymbolChunkIds` and `listWalkChunkRows` are query dependencies but remain B existing losses, not new gaps.
4. First capability groups: R4 exact identity/live attendance, R6 prepared code import, R2 get-body windows/slug spelling, R3 evidence probe/frozen delivery, R5 relational/date metadata, R8 segmented writes/overlays. Ordinary tiny `get` bypasses body=none/around-chunk counts, and tiny import bypasses segmented staging and code edges.
5. Extended A includes doctor counts/ghost pages/storage shelf and sync path removal. These must not inflate strict C1 coverage.

## Hypotheses evaluated

- **Absent typed name means dead:** rejected for most members. Current product paths retain inline SQL (e.g. get body chunks, owner identity, relational hydration, connector DB cursor, takes horizons). Exact reference absence cannot remove that debt.
- **Generic executeRaw refusal is B:** rejected. Master registers executeRaw/raw_sql and installs the generic refusal in rust-engine.ts:889-897. Only the 12 assigned exact member gates and asserted pins already in audit PR11311 count B; their helper throws engine_capability_missing with that member. No new gate/carried member found.
- **Later owner of some callers defers the whole member:** rejected where doctor or query also uses it (repair page scan, shelf read, evidence dates, relational reads). C rows contain concrete manifest owner evidence or explicit remote/member branches.
- **Standalone personal Part5 features do not fit the narrow taxonomy:** initially unresolved; resolved by authorized ruling EMBER-5b-broad-A: all live personal Part5 features are A, c1=false unless a fresh-path core verb reaches them. No code implementation or carried status changed. 19 prior unresolved rows are now A/c1=false.
- **Original stubs are a correct Rust reference:** rejected. Historical list-reads.ts returns [] for take horizons/latest grades and some upload/attribution reads; current forecast/takes-horizon raw product readers remain live. A port must handle populated states or name the loss, not transplant a fresh-empty stub.
- **All four initially unknown helpers are dead:** rejected for completed checkpoint keys, takes horizons, and global purge withdrawals: current connector/takes/segmented overlay SQL equivalents exist. Accepted only for `listPurgeTombstones` public member: no original product caller, no current src token; native NAPI delegate/store/tests only. Current export's fact-withdrawal overlay has a different result/contract, not the unused fact+take inspection member.
- **invalidateContentDriftChunks is a dead SQL-only helper:** REJECTED after parent supplied a missed direct helper caller. Current content-drift-sweep.ts:146 calls invalidateContentDriftBatch -> engine-sql/chunks.ts:675 raw SQL; commands/embed.ts:1861 and embed-stale.ts:576 invoke sweep. D changed to C because exact owners are Part6.3 sweep and Part8.2 embed callers. The earlier public-name-only search was insufficient.
- **search_exact being in an 8.2-owned file makes snippet reads C:** REJECTED. CLI search --exact aliases the operation before ranked dispatch (cli/main.ts:365; cli/command-route.ts:25). readExactSnippetChunks/listExactRescanChunks are A/c1=true.
- **remote-only quoting/privacy helpers can be deferred by guessed Part8.5 ownership:** discarded owner guess. Retained C only from actual exclusive branches: chronicle.ts:47/tags.ts:90 skip trusted-local; privacy-hold-reply.ts:65 -> private-visibility.ts:521-522 requires non-owner remote caller. Rust remote tools are globally refused until access_control is supported.

## Authorized broad-A scope

Ruling EMBER-5b-broad-A resolves all prior personal standalone taxonomy exceptions: storage-find/list, proactive brief/context-pack/hooks, attribution/history/policy reads, get_usage, reindex --segmented, resumable upload, and symbol-edge maintenance are A/c1=false. Every row keeps its command/operation and current raw file:line. This does not turn source ownership into completed integration or expand the strict fresh fixture. c1 fields are JSON booleans, never strings.

## Measured PR-sized capability groups

Historical source spans come from measured-original-symbols.json (TypeScript AST and Rust lexical fn spans) and were independently checked against representative original adapter/native definitions. Row estimated_source_lines is the measured implementation-symbol sum, NOT a predicted whole PR. Group budgets conservatively include whole original implementation-file unions (except giant SQL engine facades, where only actual member spans belong) and 25% integration allowance, at least 2x measured member spans. If a family union exceeds the ceiling, the stated 3x symbol spans +1500 integration budget explicitly REQUIRES symbol extraction; never copy an oversized family wholesale. Dependencies/wiring can change budget; remeasure actual source diff before implementation. All estimates exclude tests.

| Group | Members | Measured original symbol lines | Full original implementation file context | Conservative source budget | Scope |
|---|---:|---:|---:|---:|---|
| R1-doctor-read-counts | 3 | 120 | 2081 | 2700 | non-C1 |
| R10-graph-code-walk | 8 | 676 | 7050 | 8900 | C1-conditional |
| R11-attendance-and-connectors | 6 | 185 | 3356 | 4200 | non-C1 |
| R12-forecast-journal | 5 | 263 | 3812 | 4800 | non-C1 |
| R13-withdrawal-and-access | 12 | 568 | 8668 | 10900 | non-C1 |
| R14-storage-shelf | 3 | 191 | 2697 | 3400 | non-C1 |
| R15-write-attribution | 6 | 325 | 1705 | 2200 | non-C1 |
| R16-proactive-brief | 6 | 449 | 757 | 1000 | non-C1 |
| R17-dead-engine-only | 1 | 26 | 2370 | 0 | non-C1 |
| R18-content-drift-sweep | 1 | 113 | 2533 | 3200 | non-C1 |
| R2-get-body-windows | 3 | 111 | 1421 | 1800 | C1-conditional |
| R3-search-delivery | 5 | 401 | 6640 | 8300 | C1-conditional |
| R4-identity-and-links | 3 | 188 | 6170 | 7800 | C1-conditional |
| R5-relational-recall | 5 | 296 | 1150 | 1500 | C1-conditional |
| R6-code-import-and-scan | 5 | 260 | 4672 | 5900 | C1-conditional |
| R7-sync-path-resolution | 3 | 113 | 2697 | 3400 | non-C1 |
| R8-segmented-page-lifecycle | 9 | 318 | 10170 | 12800 | C1-conditional |
| R9-repair-and-doctor-pages | 12 | 716 | 5851 | 7400 | non-C1 |

R17 now contains only listPurgeTombstones, a dead-member inventory, not a recommended implementation PR. R13 managed/remote/access work should remain with actual owning later part, not pulled into core C1 merely to fill a group. Former unresolved personal rows are now A/c1=false under the ruling. Group inventories are in read-groups.json; each budget is <=15,000 source lines but not an approval to build.

## Existing named stops

- `listSymbolChunkIds`: audit src/core/search/two-pass.ts:90; pins test/part5-refusal-other.test.ts:153.
- `listWalkChunkRows`: audit src/core/search/two-pass.ts:214; pins test/part5-refusal-other.test.ts:147.
- `listSupportedChunkIds`: audit src/core/code-intel/recursive-walk.ts:164; pins test/part5-refusal-other.test.ts:199; loop:206.
- `listSymbolLanguages`: audit src/core/code-intel/recursive-walk.ts:141; pins test/part5-refusal-other.test.ts:198; loop:206.
- `countKeptAtomRetirements`: audit src/core/repair/atoms-restore.ts:84; pins test/part5-refusal-other.test.ts:197; loop:206.
- `hasSegmentedHistory`: audit src/core/persistence/moved-pages.ts:259; pins test/part5-refusal-other.test.ts:279.
- `listLivePagesByFileName`: audit src/core/persistence/moved-pages.ts:343; pins test/part5-refusal-other.test.ts:167.
- `listLivePagesBySourcePaths`: audit src/core/persistence/moved-pages.ts:337; src/core/persistence/moved-pages.ts:404; pins test/part5-refusal-other.test.ts:280.
- `listLivePagesSharingFrontmatterId`: audit src/core/persistence/moved-pages.ts:350; pins test/part5-refusal-other.test.ts:168; test/part5-refusal-other.test.ts:256.
- `listRestorableAtoms`: audit src/core/repair/atoms-restore.ts:67; pins test/part5-refusal-other.test.ts:196; loop:206.
- `listStaleAtoms`: audit src/core/repair/stale-atoms.ts:81; pins test/part5-refusal-other.test.ts:200; loop:206.
- `readLivePagesByIds`: audit src/core/repair/moved-pages.ts:195; pins test/part5-refusal-other.test.ts:281.

## Checks and limitations

- Confirmed 96 unique rows exactly equal read-input member set; no class inferred from status alone. No status=carried.
- Read all 12 exact audit gates and representative assertion bodies, including loop-pinned cases at test/part5-refusal-other.test.ts:196-206. This source check is not a test run or CI execution claim.
- gstack check: `gstack: fail not-installed — no gstack checkout at /home/ubuntu/.local/share/gstack`; static read-only work continued, no gstack workflow claimed. Host issue recorded, no installation changed.
- No new machines started: 0 VMs left.

https://github.com/garrytan/gbrain/blob/8c0b5c12a9f811c8eca1035b396b59d9e6ef72b2/src/mcp/engine-access-refusal.ts#L14-L25

## Final historical fresh-proof check

Read input/original-fresh-proof.ts copied from historical b882 test/rust-fresh-init-e2e.serial.test.ts. Named sync steps :453 and :466 are real; doctor is not named. Assigned listLiveSlugOrigins/listPathTwinSlugs/readFirstLiveSlugAtPath remain A/c1=false because their current callers are exclusively removal/rename resolution (sync-git.ts:90-124, commands/sync/deletes.ts:175, renames.ts:177) and the supplied proof adds/edits files without deleting or renaming. This is narrower than saying sync is absent. All final c1 fields are JSON booleans. Aggregate slice design is left to main; group estimates are supporting historical measurements only.
