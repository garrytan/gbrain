Seed: python3 random.seed(20261219); random.sample(rows, 15) over the 516 rows of scripts/remote-flag-reads-baseline.tsv at 7fae1cfa5c.

| # | path | unit | count | class | reason |
|---|---|---|---|---|---|
| 1 | src/core/repair/fences.ts | applyFence | 1 | WRITE-TRUST | repair apply gate (task G2); repair is CLI_ONLY and refuses --as (main.ts:370). |
| 2 | src/core/persistence/sync-pass-run.ts | triageRound | 1 | WRITE-TRUST | Gates which unsettled paths the pass imports (line 630: !remote with drift or dirty imports), so it decides write admission; remote is the persisted writer authority read at sync-pass-run.ts:853 (authority.writer.remote). |
| 3 | src/core/ops/contract.ts | Operation | 1 | COMMENT | every counted read is in a comment: Local CLI callers (ctx.remote === false) bypass scope enforcement |
| 4 | src/core/ops/image.ts | op:search_by_image | 1 | TRANSPORT | spend attribution: remote OAuth clients are charged through the reserve ledger; no read selection. |
| 5 | src/core/ops/pages.ts | op:get_page | 2 | TRANSPORT | :162 local-only elsewhere probe already excludes applyRemoteReadPolicy; :236 assertFullReadFits is the remote frame size cap, not visibility. |
| 6 | src/core/rules/correct.ts | resumeCorrect | 1 | TRANSPORT | not --as reachable: correct has hidden cliHints (ops/correct.ts:33), while correct/rules/call commands are CLI_ONLY and main.ts:370 rejects --as. |
| 7 | src/core/utils.ts | ATOMS_SCAN_HASH_KEY | 1 | COMMENT | every counted read is in a comment: `remote === true` so a remote put_page cannot suppress mining). |
| 8 | src/core/think/index.ts | loadThinkCalibrationBlock | 1 | TRANSPORT | forwards to a preview-aware helper/policy answer: runThink operation callers ops/takes.ts:365 and verbs.ts:407 pass appliesHiddenCitationPolicy(ctx), so preview opts.remote is true. Host commands/think and cycle/auto-think intentionally pass false; |
| 9 | src/mcp/recall-inline-budget.ts | budgetMcpRecallResult | 1 | TRANSPORT | Transport-only recall result size/compaction budget. The task intentionally keeps local output-volume budget distinct from member read visibility; selected contents require their own reader policy before this cap. |
| 10 | src/core/git/commit-push.ts | pushBase | 2 | TRANSPORT | Git ctx.remote is a repository remote name/ref (origin), not OperationContext.remote or caller trust. Fetch/push/ref formatting does not represent a member visibility branch. |
| 11 | src/core/persistence/write-secrets.ts | screenWriteSecrets | 1 | WRITE-TRUST | Screens caller-supplied parameters before journaling; the local bypass preserves intentional local write trust and reads no stored page detail. |
| 12 | src/core/ops/loops.ts | op:loops_close | 1 | WRITE-TRUST | The loop close/mute/unmute predicate confines which source the caller may mutate. Returned values are the caller-requested transition/count, not a stored hidden loop body; keep trusted-local write reach intentionally. |
| 13 | src/core/rust-engine/store-members/cli-reads-ops.ts | scanExactBatch | 1 | TRANSPORT | forwards to a preview-aware helper/policy answer: search_exact supplies remote:appliesHiddenCitationPolicy(ctx) at ops/search-exact.ts:193; runExactScan at search/exact-scan.ts:214 forwards that policy bag. |
| 14 | src/core/persistence/file-repair.ts | assertTrustedRepairCaller | 1 | WRITE-TRUST | Admission of managed_file_repair requires a trusted local writer and application origin. This guard authorizes filesystem mutation; it does not project a repair read/report. |
| 15 | src/core/ops/search.ts | evidencePlanFor | 1 | TRANSPORT | resolveEvidencePlan uses this raw remote argument only for evidence-budget clamping (evidence-delivery plan builder). Read visibility is supplied separately. |
