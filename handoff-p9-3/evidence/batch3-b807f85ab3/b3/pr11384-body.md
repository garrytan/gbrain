The optional Rust engine now serves 54 more typed members with the same answers as PGLite and Postgres, so 74.9% of the engine contract runs on it. Recall rows keep their fence fields, remember and forget read the owner-identity bindings, a purged page's version change reasons stop leaking, and embed --stale --facts works again with the Postgres anti-join fix. Nothing to do on upgrade; the Rust engine stays off by default.

## What changed

**Typed members on all three engines (PGLite, Postgres, Rust).** 33 fact-and-repair members ("Own-33") and the 21 manifest members with no prior contract ("Exact-21") now run as typed engine members everywhere: conversation fact windows, embedding install, fence cells and hold rows, the fact supersede link, the held-move and lock reads, the supersede/withdrawal/purge-effect writes, and the repair members `gbrain repair` applies (supersede, link-struck, restore, re-date, detach) plus the take supersession. Their exact master SQL and bind shapes are pinned, every member has fail-first parity tests on all three arms, and the parity cases now compare full rows across arms — exact JSON, Date instances and row order, with only ids and timestamps normalized by name.

**The embed --stale --facts fix.** The stale-fact embedding census, batch and install statements return to master's exact shape from the Postgres timeout fix (#11356): the OFFSET-0 fingerprint lateral, the one-anti-join-per-fingerprint withdrawal guards and the batch's not_withdrawn column. A review round caught this branch's flat rewrite re-introducing the per-pair fingerprint recompute the timeout fix removed, and the 35 embedding tests it broke pass again.

**The fence-field fix.** Rust recall rows preserve the fence fields (the 7.4 repair), so a recall over the Rust engine reports the same fenced fact rows the SQL engines do.

**The owner-identity privacy fix.** The first-day fact bindings — the reads a remember, a retire and a forget use (withdrawal claim, lexical contest candidates, restated private copies, write receipt, member-page withdrawal, fact visibility, replacement target, forget lookup) — are wired on all three engines, so the owner-identity privacy rules apply identically wherever the brain runs. On a Rust brain, a remember save by an owner with no member principal now refuses on the same withdrawn facts Postgres does: a withdrawn fact whose source page and entity page have no page row still counts.

**The refusal loss table.** 51 forwarded writes whose lost response no public read can verify are inventoried in the owner-IPC confirming-reads table; 46 of them answer "operator inspection required" and never promise a retry (the people-promotion and no-op-settle writes joined the set a review round found unlisted), and the five lock members advise that a rerun repeats nothing instead of entering the operator set. The operator-inspection set is pinned at 46, and an integrity test keeps every advice row either in the operator set, a safe rerun, or naming real read members.

**The capability floor.** A capability is reported only when every member classed under it is served, which is why the floor can only lose capabilities; `test/rust-engine-capability-classes.test.ts` pins that floor again at runtime (its restoration condition — the typed members of the part this builds on — is now met), checking that every `implemented` member exists at runtime, that every refusal names its exact capability, and that every reported capability is fully served.

**The type-group move.** The decide members moved to their own engine-member type group and the new rows live in class-body form on the engines' type groups, keeping every engine file under its committed size ceiling (no ceiling was raised).

**The Chronicle pin updates.** The Chronicle retirement mirrors (completed-retirement/supersession mirror, executor discovery retirement, retired filtering) are served as typed members on all three engines, with the executor SQL pin and the parity coverage rows updated to match. The 5.10 publication closure is not imported; Chronicle 8.7 remains a named loss.

**Track 2 conversion of 33.** The 33 members' raw SQL in `src/core` moved behind typed engine methods; the raw-SQL ratchet baselines shrink to the counts that remain, and the callers that no longer write directly left the write-attribution and write-gate inventories.

**Quiet shadow sessions.** The follower's write map returns master's bumpPageRetrievals row and the six read-only member rows a recovery pass on this branch had dropped, so a quiet serve session keeps its coverage watermark instead of re-running a full pass.

**People-promotion receipts.** Wiring the people-promotion receipt on `deletePages`/`purgeDeletedPages` is a named backlog item, not part of this change.

## Why

The Rust engine is becoming the zero-config default for new brains. It gets there one subsystem at a time, with byte-identical answers to the SQL engines proven by parity tests on every member; this part closes the fact, repair and Chronicle-retirement families so recall, repair and purge flows work the same on any engine.

## Blast radius

Engine-internal: the typed members run behind the engine flag and change no engine default. The restored PostgresEngine facade rows return members an earlier recovery on this branch had dropped (Postgres answered `undefined` where PGLite served the member). The store crate's domain boundaries stay under the frozen allowance (683 module pairs, shrink-only; two freed pairs removed). The seed-format v0.60.766 comparison names the fact write-token stamps as this build's own records. The Rust batch of the stale-fact embedding scan answers not_withdrawn for every returned row, matching master's SQL semantics (the scan drops withdrawn facts before they become rows). The serial-test lane's four embedding-install files exit non-zero on machines with ambient embedding keys configured (their tests pass; reproduced on master) — an environment artifact, not from this change.

<details><summary>Agent notes</summary>

## Approvals
| Ask | His words | By | Scope |
|---|---|---|---|
| Rust engine part PRs at about 15K source lines, parity-gated, byte-identical output, reviewer-merged | "Do it" (Dec 2) | Owner go-ahead | The Rust engine plan of record (internal/docs/designs/RUST_ENGINE.md) |

Opened by an agent through the sandbox's GitHub login; GitHub shows the repository owner's account as the author.

### Testing

- `bun run verify`: 111 checks pass, 0 fail (1 designed skip).
- Part 7 parity on all three arms (PGLite, Postgres 16 + pgvector, Rust addon): Exact-21, facts, repair33, checkpoint, replay, first-day bindings, chronicle backfill, seeded-embedding-withdrawal — all green, full-row comparison, every fix fail-first.
- `scripts/ci-census-tests.sh --run 1 2` and `--run 2 2`: green.
- `bun run check:regen-all`: all 26 generated artifacts fresh (goldens regenerated deliberately over this tree).
- Typecheck green (`NODE_OPTIONS=--max-old-space-size=12288`).
- `bun scripts/check-master-preserved.ts`: PASS (0/38 master commits with unapproved tree differences).
- Store-boundaries check: ok (548 files, all on the allowlist; its 281-test suite green). `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`, `cargo test -p gbrain-store --lib` (1731 tests, all green), the pathological suite (947 tests) and the fact-embedding serial/oversized/truncation/antijoin/backfill suites: all green.
- Final head targeted lane (every test file this PR adds or changes, each in its own process, on PGLite, Postgres 17 + pgvector and the Rust addon): 609 pass, 0 fail, 2 skip.
- The embed-11350 antijoin plan test passes on both Postgres and PGLite. The shadow serve short-session suite (which the write-map regression broke) passes on the CI-pinned Postgres image.

### Size

Source lines vs master (tests and fixtures excluded): +4,324 / −906. Inherited lines vs master: 0 (the part-6 head this branch built on is already in master's history). Test lines (+5,459) do not count toward the cap.

### Review evidence (two-model, round 1 at the pre-fix head)

- Gemini carbon: 3 MUSTs — the embed --stale --facts statement rewrite (fixed: master's #11356 statements restored byte-exact, not_withdrawn on all three arms, the moved module keeps them outside the engine-sql dynamic-SQL scan as master did, and the raw-SQL ratchet row names the move), the rule409 surface census (fixed: six Chronicle members allowed by name), the seeded-embedding-withdrawal lane (fixed: moved under test/engine-parity/, REQUIRE guard added, stress repro fails loudly now). 1 NIT bundle — first-day methods list, repair33 afterAll gates, wall-clock decay: all fixed; the keyless-remember raw_sql stop is expected by name on the Rust arm (master's remember path still runs one raw read there; converting it is 7b's Track 2 work).
- Gemini neon: 7 MUSTs — the seeded lane (same as carbon), strict typed-refusal handling in first-day and chronicle parity (fixed), full-row comparison across arms (fixed) including the scanUnfencedFactRows Date-vs-string bug (fixed with the withDates codec), the pruneHoldingPageVersions newest-5 assertion (fixed), the maxConversationRowNum empty-page null (fixed), the owner-IPC advice integrity (fixed: the six unlisted members joined the operator set, pin 46), the repair33 afterAll arm gating (fixed). Mutant table: TS-02, TS-08, TS-12, TS-13, TS-15, TS-16, TS-17 and RS-02 each re-injected red and reverted green, caught by the named tests in this push.
- Why check-master-preserved missed the embed SQL undo: the checker compares blobs on paths that differ from master; the flat statements lived on a new path it had no baseline blob for, so no old blob matched — the ratchet pin now holds the composed master text itself.
- Cross-model review: Gemini carbon and neon delta rounds both PASS on cf42e1bc6f; the head adds only a plain master merge.
- Post-review edit (6d6ba7ad30): test mocks moved to the typed cleanup call after full-ci; no source change. The head then adds only a plain master merge (d5712bfe63).

### Review findings and where each landed

| Finding | Outcome | Commit |
|---|---|---|
| sb#1 | fixed | 629d9ad61b |
| sb#2 | noted (D1) | none |
| ov#1 | fixed | 9df5e6841b |
| ov#2 | fixed | c1d14ec770 |
| ov#3 | fixed | 9da36ef221 |
| ov#4 | noted (C1, master bug at parity) | none |
| ov#5 | fixed (duplicate of sb#1) | 629d9ad61b |
| ov#6, ov#7 | noted (D1) | none |
| review-bot finding 01M9HCEFVQ5K69XX9XPJAXPEBT (owner with no member principal skipped withdrawals with no page row) | fixed, red first | red a1af9d870f, fix 6adfc28558 |

The review-bot fix was proven fail-first: the new parity case failed on the Rust arm before the fix (expected `people/alice-example`, received null), passed after it (all 13 tests in the first-day file are green on all three arms), failed again with the fix reverted and the addon rebuilt, and passed again with the fix restored.

### Verification passes after the review rounds

p8; p9 (abandoned); p10 (superseded); p11 (abandoned); p12 (abandoned; its findings were repeats); p13 clean, with each finding given a disposition below; then one targeted read-only check of the review-bot fix, with no findings. A final money, gate and auth reread at the final head (p14t) raised two findings. Both repeat known items: D2 (chronicle-executor.ts) and the A2 residual (part7-facts.ts:37). Both are noted.

### Docs commits

84090df2e0; c0dcb2b2e0 (review-bot finding 01M9H7WBF8HP2TXSEQXRPRG1WV); d9d1ce89a4; 0d62391fbb (review-bot finding 01M9HA2W1TERGA2QFXT5TW741R); 44a0cf8069 (review-bot finding 01M9HAN6ZTJDFWZE31FKZZHQND); 38b6976b95 (the four corrections of a docs audit); cf42e1bc6f (the store crate boundaries plan counts the one import site the review-bot fix added; no new module pair, the allowlist is unchanged).

### Known gaps and notes

- **A2 residual:** inside a caller's transaction, the Rust embedding-install member throws AbortError after the write, with no savepoint. The only caller, embed-facts, propagates the error.
- **Late-cancel gap list** (a cancel that arrives after the native call starts does not stop the write): addTimelineEntriesBatch, upsertChunks, addTakesBatch, addLinksBatch, expireStaleWriteClaims, stampWorktreeHeartbeats, updateTakeEmbeddings, insertWriteRequestGroup, insertWriteRequest, reserveChronicleJudgeSlot, the chronicleStore writes and the chronicle-ledger.ts:99 dispatcher. A native cancel token is a later idea.
- **Master bugs kept at parity, each with a master follow-up:** #4, a held read waits for writes that started after it queued (reproduced on master 44449de19f); D3, a failed conversation clear can delete its audit rows because master's `clearConversationFacts` runs its three statements without a transaction.
- **D2 guard:** queueCampaignRow, failExhaustedCampaignRows, supersedeStaleRows, claim, setNextAttempt, addAttemptCost, finish and deleteEventTimeline through chronicleStore skip shadow invalidation; the first production caller must route through the invalidating wrapper first.
- **D5:** the Rust ChronicleDiscovery now requires `retireReasons` (executor.rs:75). TypeScript and the addon ship in one package, so only a mismatched build fails.
- **(c):** lockPageById, lockReconcileRevision and lockSourceShared sit in UNMAPPED_WRITE_MEMBERS (write-map.ts:307), with a follow-up.
- **(d), Low:** factId refuses a string bigint id above 2^53 (part7-facts.ts:18).
- **High gap, named (ov#1 of the last pass):** the native insertWriteRequest accepts a v1 put_skill with a page target and skips the disabled-publication and registered-owner checks of the SQL trigger (schema.sql:3037). The first production caller must add these guards to the native member first. Today no source code calls it on a Rust brain, and no parity case is declared for it (coverage.tsv:840).
- **False positive (ov#2 of the last pass):** readSourceMembership drops its lock option, but its only locking caller (group-publish.ts:367) runs inside the gated Rust transaction, which holds the single writer.
- **Follow-up (ov#7):** native queueCampaignRow accepts maxAttempts 0 (executor.rs:322); the SQL CHECK (schema.sql:2169) refuses it.
- **Performance follow-up (ov#8):** native chronicle discovery is quadratic (executor.rs:398/921).
- **Low, unreachable (ov#9):** with empty slug tokens, the SQL factsOrAliasesMayMatch answers false (part7-facts.ts:47) while Rust checks aliases (cycle.rs:451); recall returns false before either runs, as master does.
- **Noted, fail-closed:** an owner identity whose member id is not valid gets a typed `engine_capability_missing` refusal on Rust, where the SQL engines answer. The new withdrawal rule's NULL-slug, soft-deleted, private and cross-source variants were checked by reading, not by a test.
- transcript-quote's tier floor is a raw_sql read that refuses on a Rust brain (a known gap outside 7a, for the live-traffic raw_sql list).
- **Changed advice line:** routes.ts ownerEarlierCallRunning, for OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED.
- **Other notes:** the p6 #2 finding was a false positive (an xmin difference between arms); check:regen-all does not cover test/engine-parity/coverage.tsv, so refresh it by hand; three cli-contract JSON cases fail locally on clean master 43182fdf53 while master CI is green; `chronicle --yes` on Rust is a named loss.
- **Repeats, noted:** the embedding_disabled FOR SHARE read (p6 ov#4); the impact log scan per job delete (p6 ov#10); the zero-limit Rust embedding read scans the whole source (embed_backfill.rs:261); the readChronicleRow smoke test depends on declaration order (test/engine-surface-coverage.test.ts:507).

### Docs debt (not fixed here)

- No named reference contracts for readStaleFactEmbeddingCensus, listStaleFactEmbeddingBatch and installFactEmbeddings.
- No distinct reference for the engine-global rewriteTimelineRow mapping; the owner-IPC reference does not describe the chronicleStore factory lifetime.
- facts.md names `listUnarchivedSourceIds` and readLiveFactEntityPage near its served list; facts.md lines 562-565 repeat the rows at 568-571.
- repair-bookkeeping.md's managed-sync orphans section, and lines 124-125 name store-members/repair-page-reads.ts, which does not exist.
- The facts_quoted.rs:4 comment names store-members/facts-quoted.ts, which does not exist; the quote.rs:163 comment says "matches nothing" where the code raises invalid_argument.

### Disclosures

- The fixes after the review rounds, and the p8 to p13 passes, have no review-log rows. The receipt counts them as unbound, and it accepts that count.
- p7's review binding changed (e3a9f7afd6 to 14e41ad285). p7t verified dirty (four briefs, one output).
- Docs audit attempts: one install refusal, five Bun-version refusals (three counted, one not counted, and one whose count was not recorded), three cancelled runs (one because the review-bot fix moved the head), four blocked runs whose corrections are the docs commits above, and the final run at this head, which is current.
- `bun install` was rerun to restore a missing `@gskills/core` package. The p4 token cb66dd46 was abandoned. The p5 reader d712dc59 reported nothing blocking. About 5 seconds of work ran on a detached HEAD, followed by a full rerun with every check passing. The budget ledger was rebuilt, so earlier spend is unmetered. gstack is pinned at aa6e98214. The p1 trailers lack `reader=`. The line 47 claim was corrected. The p6 row is stamped 890cc81bf7. The p7 scope renders as standalone at 508b421c5c. The red-team read tree e46978d942.
- CI was red on 6adfc28558 because the boundaries plan's site counts were stale; cf42e1bc6f fixed them.
- The review-bot fix landed after p13. One targeted check and the final money, gate and auth reread reviewed it; no full specialist pass did.
- The pregate does not pass: seven new `test/part7-*-worker.ts` helper files have no test lane in master's pregate policy, and the branch's lane cannot count until it lands on master. CI on this head is the test evidence instead. Its first run here also refused the install verdict, which covered only document-release; the install was certified again for ship and the rerun passed every guard.
- The local Postgres first ran with C.UTF-8 collation, so the en_US collation pin in part7-facts21 failed; the lane above ran again on an en_US database.

Refs #11323
Refs #11356

</details>

<!-- gstack:agent-notes -->
<details><summary>Agent notes</summary>

```gstack-ship-receipt
{
  "schema_version": 1,
  "pr": 11384,
  "head": "2749e329db50a8bc45291a66902937b402e3ab04",
  "version": "0.60.835.0",
  "base": "master",
  "gate": {
    "part7a-targeted": {
      "pass": 609,
      "fail": 0,
      "skip": 2
    }
  },
  "calls": 107,
  "session_kind": "unattended",
  "run": "part7a-ship-d728b0",
  "head_tree": "9930a47648f7e2aedae5e3b6a50feb68bc628cd4",
  "product_patch_id": "b5e46e6ed6211ddfec6e6ec3682dde6b4e61e206",
  "gstack_version": "1.110.2.0",
  "review_depth": {
    "depth": "full",
    "class": "gate",
    "runtime_lines": 5695,
    "rules": "81dbe6d226e4212a",
    "base": "b7a2898d62ab33e38537b8e51bba06350f348fe5",
    "registry": "b7a2898d62ab33e38537b8e51bba06350f348fe5",
    "gate_scan": {
      "tagged": 1,
      "head": "2749e329db50a8bc45291a66902937b402e3ab04"
    },
    "reasons": [
      "gate-class",
      "risk:money",
      "risk:auth",
      "risk:security",
      "risk:data",
      "runtime=5695"
    ],
    "risk": [
      "money",
      "auth",
      "security",
      "data"
    ],
    "mode": "panel"
  },
  "issues": {
    "fixes": [],
    "refs": [
      11323,
      11356
    ],
    "flakes": []
  },
  "docs": {
    "status": "current",
    "scope": "read-only document-release audit at the final head: every changed doc reviewed, no corrections needed; coverage debt is listed in the Agent notes"
  },
  "review_loop": {
    "passes": 6,
    "blocking_found": 68,
    "deferred": 0,
    "noted": 15,
    "fixed": 40,
    "scope": "frozen",
    "rounds": 6,
    "unrecorded": 28,
    "ledgers_read": 9,
    "unbound": 52
  },
  "gate_dispositions": [],
  "review_targeted": {
    "classes": [
      "money",
      "gate",
      "auth"
    ],
    "rules": "28a7f7bb37a3f1bd",
    "brief_sha": "11e787e14e2e0f793358c8486a66dac20358dde9a875fc139d63a6d909143892",
    "product_patch_id": "b5e46e6ed6211ddfec6e6ec3682dde6b4e61e206",
    "status": "done",
    "findings": 2,
    "raised_by": "targeted"
  },
  "outside_voice": {
    "status": "completed",
    "provider": "openai",
    "model": "gpt-6.2-astra",
    "family": "openai",
    "native_family": "anthropic"
  },
  "review_exclude": {
    "source": "origin/master@b7a2898d62ab",
    "patterns": [
      "docs/**",
      "rust/docs/**",
      "test/fixtures/goldens/**",
      "rust/crates/gbrain-store/tests/fixtures/english_stem.tsv",
      "rust/crates/gbrain-store/tests/fixtures/ts_parse.json",
      "rust/crates/gbrain-store/tests/fixtures/tsearch.json"
    ],
    "applied": [
      "rust/docs/**",
      "test/fixtures/goldens/**"
    ],
    "excluded": 9,
    "excluded_bytes": 557080,
    "kept": 10,
    "gate_tagged": [],
    "patterns_sha256": "e4a9dfe0e9af98e9f3fb4f2d9d13b8844a380f3ea2b8fd4d1cd94f6e4c57b297",
    "list_sha256": "f16df0bb4d5ef27487ea77ecfd93f2d901afdf2de3e022b2c4384cb9d1a017c7",
    "digest": "54bea69a9f03e968b584f0b84075af6e422b73be1d2508ba9d09139f16cbb773"
  },
  "carry": {
    "from": "cf42e1bc6f14b5bd179ac1640172c9f977afab2e",
    "reason": "base merge + release metadata + base merge + test-only change + release metadata + base merge + release metadata",
    "product_patch_id": "b5e46e6ed6211ddfec6e6ec3682dde6b4e61e206",
    "changed_paths": [
      "metadata:.claude-plugin/plugin.json",
      "metadata:.codex-plugin/plugin.json",
      "metadata:BOOTSTRAP_FOR_AGENTS.md",
      "metadata:CHANGELOG.md",
      "metadata:VERSION",
      "metadata:changelog.d/feat-relay-v2-handoff-webhooks.md",
      "metadata:changelog.d/feat-relay-v2-worker-acp.md",
      "metadata:changelog.d/fix-context-engine-hardening-gst-6162.md",
      "metadata:changelog.d/fix-gst-6233-multihop-query-retrieval.md",
      "metadata:changelog.d/fix-sharding-export-surface-oom.md",
      "product:docs/architecture/key-files/commands-5.md",
      "product:docs/guides/relay-v2-session-control.md",
      "product:docs/mcp/OPENCLAW.md",
      "product:docs/mcp/TOOL_REFERENCE.md",
      "metadata:openclaw.plugin.json",
      "metadata:package.json",
      "metadata:plugin-variants/gbrain-coding/.claude-plugin/plugin.json",
      "metadata:plugin-variants/gbrain-coding/.codex-plugin/plugin.json",
      "metadata:plugin-variants/gbrain-coding/README.md",
      "metadata:plugin-variants/gbrain-daily/.claude-plugin/plugin.json",
      "metadata:plugin-variants/gbrain-daily/.codex-plugin/plugin.json",
      "metadata:plugin-variants/gbrain-daily/README.md",
      "metadata:plugin/README.md",
      "product:plugins/gbrain-context-engine/index.js",
      "metadata:plugins/gbrain-context-engine/openclaw.plugin.json",
      "product:scripts/build-qm-memory-contract.ts",
      "product:scripts/check-agent-contract.ts",
      "product:scripts/engine-raw-sql-baseline.tsv",
      "product:scripts/generate-flag-registry.ts",
      "product:scripts/generate-openclaw-context-engine-plugin.ts",
      "product:scripts/page-body-readers-baseline.tsv",
      "product:scripts/silent-read-catches-baseline.tsv",
      "product:scripts/structural-suites.tsv",
      "product:scripts/tool-reference-notes.json",
      "product:src/cli/command-table.ts",
      "product:src/cli/commands/append.ts",
      "product:src/cli/flag-equals.ts",
      "product:src/cli/search-row-format.ts",
      "product:src/cli/top-help.ts",
      "product:src/commands/doctor/checks/db-ahead-of-git.ts",
      "product:src/commands/doctor/checks/folder-access.ts",
      "product:src/commands/doctor/checks/graph-embedding.ts",
      "product:src/commands/doctor/checks/graph-health.ts",
      "product:src/commands/engine-shadow-seed.ts",
      "product:src/commands/engine-shadow.ts",
      "product:src/commands/extract.ts",
      "product:src/commands/recall.ts",
      "product:src/commands/relay-v2-webhook.ts",
      "product:src/commands/relay-v2-worker.ts",
      "product:src/commands/relay-v2.ts"
    ],
    "merge_commits": 3,
    "range_diff": "1:  c61599228e =   1:  c61599228e Isolate approved engine diagnostics on master with explicit proof prerequisites\n  2:  8d7e7f37f6 =   2:  8d7e7f37f6 Register isolated diagnostics proofs in coverage and Postgres checks\n  3:  214fe3b1ed =   3:  214fe3b1ed Add source and relationship producers required by diagnostic proofs\n  4:  188dfb338f =   4:  188dfb338f Rename source display names through typed engine members\n  5:  84c324ff8d =   5:  84c324ff8d Read chat usage through typed members with consistent equal-cost ordering\n  6:  94daca213d =   6:  94daca213d Preserve diagnostics handoff and reproducible checks for the next workspace\n  7:  33ea9fcfe5 =   7:  33ea9fcfe5 Include portable test evidence and normalized handoff checksums\n  8:  e9a764a176 =   8:  e9a764a176 Keep Rust engine handoff files outside the review branch\n  9:  3ede5a19c4 =   9:  3ede5a19c4 Classify diagnostics reads and writes for the native writer gate\n 10:  2d1b7338a9 =  10:  2d1b7338a9 Classify diagnostics calls without hiding shadow invalidation gaps\n 11:  947023fc14 =  11:  947023fc14 Keep diagnostics from duplicating full page body readers\n 12:  9411535007 =  12:  9411535007 Refresh generated diagnostics status and adapter identities\n 13:  06fcc9e4a7 =  13:  06fcc9e4a7 Stop cancelled diagnostic requests before engine reads\n 14:  7539761490 =  14:  7539761490 Keep diagnostic facade files small and cancel all migrated Postgres reads\n 15:  1c225b702a =  15:  1c225b702a Remove unused spacing from the engine contract\n 16:  73ef79b231 =  16:  73ef79b231 Classify Part 6 owner IPC calls\n 17:  ffc3370c5c =  17:  ffc3370c5c Exercise Part 6 reads through Rust owner IPC\n 18:  508bb8902f =  18:  508bb8902f Refuse unmodeled lineage diagnostics on Rust\n 19:  79fbae80c9 =  19:  79fbae80c9 Make facade relationship writes atomic\n 20:  8e045fb828 =  20:  8e045fb828 Keep Rust keyword reindex progress",
    "covers": [
      "pre-landing review",
      "adversarial review",
      "gate integrity",
      "documentation audit"
    ],
    "reruns": [
      "CI at head (gstack-ship-queue ready requires it); test and helper code changed since the reviewed head runs there unreviewed"
    ],
    "ancestry": "linear",
    "trees": [
      "460bcd4d4eb06d5dec22b4b876073840923ecf45",
      "5a356f19718e3755a927ef59eaa4136a1ee58353",
      "f8ac9ad43f549aa86c1ef45335f5b9540733b559"
    ]
  }
}
```

```gstack-receipt-runs
{"head":"cf42e1bc6f14b5bd179ac1640172c9f977afab2e","version":"0.60.833.0","gstack_version":"1.110.2.0","run":"part7a-ship-d728b0","review_loop":{"passes":6,"blocking_found":68,"deferred":0,"noted":15,"fixed":40,"scope":"frozen","rounds":6,"unrecorded":28,"ledgers_read":9,"unbound":52},"depth":"full"}
{"head":"52c37d9d51d57aedfab8585a23213b472ad8abad","version":"0.60.834.0","gstack_version":"1.110.2.0","run":"part7a-ship-d728b0","review_loop":{"passes":6,"blocking_found":68,"deferred":0,"noted":15,"fixed":40,"scope":"frozen","rounds":6,"unrecorded":28,"ledgers_read":9,"unbound":52},"depth":"full","carried_from":"cf42e1bc6f14b5bd179ac1640172c9f977afab2e","carry_kind":"carry"}
{"head":"9b3448b5265e499ff691f81f7bd0f9cd6aabe3f2","version":"0.60.835.0","gstack_version":"1.110.2.0","run":"part7a-ship-d728b0","review_loop":{"passes":6,"blocking_found":68,"deferred":0,"noted":15,"fixed":40,"scope":"frozen","rounds":6,"unrecorded":28,"ledgers_read":9,"unbound":52},"depth":"full","carried_from":"cf42e1bc6f14b5bd179ac1640172c9f977afab2e","carry_kind":"carry"}
```

</details>

