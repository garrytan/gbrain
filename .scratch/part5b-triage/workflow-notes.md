# Workflow audit result

156/156 assigned rows complete: 115 A, 4 B, 37 C, 0 D, 0 unresolved. Status: 4 named, 152 remaining, 0 carried. All A rows have an explicit boolean c1 flag; 5 are true.

## Final authorized scope
AUTHORIZED EMBER RULING EMBER-5b-broad-A: all live personal Part5 features belong in A, with c1=false when outside the strict fresh-init path. This supersedes the earlier strict-A taxonomy: the 103 provisional unresolved rows were resolved through broadened A (personal product command ancestry) or actual later-part/managed owner proof; none was forced into D. Earlier intermediate counts are obsolete because the category definition changed and transitive product ownership was checked.

C1 = init/import/search/query/get/remember/recall CLI+MCP, plus doctor/sync only where the original fresh-init proof explicitly invokes them. Historical original-fresh-proof.ts:453 and466 explicitly invokes local named-source sync; no doctor invocation exists. The five C1 rows are maxFenceRowNum, conditional segmented import claim/renew/release, and conditional named-sync admitJob. The small historical sync fixture does NOT execute the >100-file admission branch; c1 marks command ancestry, not a fabricated runtime observation. Google connector sync is not the local named-source fixture and stays false. Doctor rows stay false.

## Evidence boundaries
- Current product master8c0b5c12a9f811c8eca1035b396b59d9e6ef72b2 has no legacy-part5-surface guard.
- Audit51fe4d369b51d9c2c51132bb19cc2054925260bb is the PR11311 Part5 cut. parsed.json current means this cut, not master. B means an exact existing guard/test pin there, not implemented master functionality.
- Historical b8820dcf10524cd0e27a5f38de3e4b07009617f4 only supplies promise mapping, original caller ownership, and measured spans. Its extracted tree is not a git worktree.
- Actual manifest file ownership is explicitly labelled. C uses actual later product file ownership or a managed/multiuser branch, never just a guessed later capability label.
- Current raw SQL means generic executeRaw engine_capability_missing, not a member-specific B stop. Caught refusals can produce unknown/zero/ledger_unavailable instead of functioning behavior.
- Audit remote MCP dispatch.ts:1024-1025 -> engine-access-refusal.ts:14-24 has independent access_control refusal unless remote===false (external Part6 prerequisite). Local handler ancestry is not remote reachability proof.
- All evidence is static source analysis; no builds, tests, provider calls or runtime assertions were run.

## Important corrections and root causes
- readPageIdInSource is A false: ops/files.ts is manifest8.3, but its other owning caller ops/loops.ts is5.10. The SQL file-upload lookup is files.ts:133. It cannot be exclusively C8.3.
- add/remove suppression and muted-loop close/requeue are A false: inbound imports across src lead to ops/loops.ts:821-877 and commands/loops.ts:403,427. The owning product is Part5.10, not guessed8.3.
- countRepoBoundSources is live MCP startup instruction readiness (server.ts:429 -> initialize-context.ts:29 -> readinessTail -> readiness.ts:691), not a proved doctor caller. All probes run before TAIL_PRIORITY filtering; sync is omitted from final tail. A false.
- listCompletedSynthJobs is managed C: historical per-key scan became exact-key batched loadCompletedSynthChildren at synthesize-completion.ts:218-250, called under maintenance at synthesize.ts:731-732. Not dead.
- listFactsForPage is C through actual caller files extract-facts.ts7.1 and bootstrap/verify.ts8.3; listBeliefStreamSlugs current inbound product owners are8.5. Budget mutations are actual repair7.5 / people9.4 callers; readBudgetLedgerDay remains A because doctor reads it.
- Atom origin/version/stamp helpers have both managed and unmanaged execution, but actual owning products are extract-atoms8.1, stale-atoms repair7.5, atom persistence6.7; C is based on those product owners, not merely a managed assumption.
- Job producers and workers are separate: sync queue admission is C1 conditional; worker lifecycle broad-A false uses jobs work or personal Dream inline drain. facts/drain.ts:217 excludes Rust and cannot prove strict-core worker execution.

## Exact named losses (B), zero carried
- chronicleStore: audit chronicle/execute.ts:88 in claimChronicleRow; test/part5-refusal-other.test.ts:317. This guards that claim helper, not every historical action variant.
- closedLoopWithActiveFact: audit persistence/loop-fact-retirement.ts:199; test/part5-refusal-other.test.ts:141. Master loops-close retry still queries raw.
- listWriterVersions: audit persistence/administration.ts:329 and writer-versions.ts:54; test/part5-rule409-reachable-guards.test.ts:88.
- recentWriterVersions: audit doctor/checks/writer-version.ts:16, persistence/writer-versions.ts:79, repair/extractor-facts.ts:278; same rule409 test:89-90. readWriterVersionCutoff is not covered by that different member name.

## Hypotheses evaluated
1. Absent historical member means dead: discarded. Current raw product equivalents, including optimized completion batching, remain live.
2. Generic raw refusal is each historical member's named loss: discarded; four exact assigned guards/pins only.
3. Sync enqueue proves every worker method runs in strict core: discarded; worker entry is separate and facts drain excludes Rust.
4. Non-core personal workflow must be C or D: discarded. Authorized broad-A explicitly includes it with c1=false and concrete command/raw anchors.
5. Doctor/import/remember/sync SQL still exists despite missing typed original API: accepted for cited A routes. Conditional branches and swallowed-refusal effects are recorded, not claimed runtime passes.
6. Named guards mean capability carried: discarded; four named stops, zero carried.
7. An unmanaged adapter forces A even when all owning products have later manifest owners: discarded for atom helpers; actual extract-atoms8.1/repair7.5/persistence6.7 owners establish C.

## PR-sized source estimates
Estimates are per slice and repeated per row; DO NOT SUM row estimates. Historical spans from measured-original-symbols.json (TS AST plus lexical Rust functions), deduplicated by file/line, excluding tests. Estimate = ceil((2*measured_union_lines+300)/100)*100 to allow caller rewiring, shared/private helpers and registries. This is a conservative planning allowance, not a proven full dependency closure; measured functions can still call larger shared support. All proposed groups below are <=15K source lines excluding tests.

| Slice | Members | Measured historical source lines | Planning allowance |
|---|---:|---:|---:|
| W01 doctor tallies, provenance and writer/loop diagnostics | 11 | 372 | 1100 |
| W02 projection queue, segmented claim and credential re-seal | 22 | 813 | 2000 |
| W03 remember fact-fence numbering and existing fact rows | 2 | 91 | 500 |
| W04 Google sync loop suppression and recheck | 8 | 406 | 1200 |
| W05 minion admission, claim, lease and terminal transitions | 9 | 927 | 2200 |
| W06 durable daily budget ledger | 6 | 181 | 700 |
| W07 chronicle ledger, executor and event projections | 20 | 913 | 2200 |
| W08 engine-copy history and lifecycle migration | 6 | 334 | 1000 |
| W09 managed receipt retention and topology cleanup | 4 | 123 | 600 |
| W10 trust proposals, tier projections and belief writes | 6 | 333 | 1000 |
| W11 phantom fact/link migration | 11 | 376 | 1100 |
| W12 Dream synthesis, completion and consolidation | 25 | 867 | 2100 |
| W13 remote admin, log retention and client budgets | 6 | 352 | 1100 |
| W14 code-only, entity and attachment lookup helpers | 4 | 144 | 600 |
| W15 generation authorship and remaining workflow adapters | 16 | 803 | 2000 |

## Process / limitations
gstack check: gstack: fail not-installed at /home/ubuntu/.local/share/gstack; no gstack workflow claimed; infrastructure issue8679 recorded earlier. No installation/configuration changes, source edits, builds, tests, Slack/PR/production messages or remote mutations. Only requested workflow scratch JSON/notes written. Static JSON integrity validates156 exact unique assignment matches, required fields, explicit C1 booleans and <=15K per-slice estimates. 0 VMs created; 0 VMs left.
