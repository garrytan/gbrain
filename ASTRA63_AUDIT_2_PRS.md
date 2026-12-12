# Astra 6.3 audit, round 2: open Rust PRs to master (2026-12-12)

## TL;DR

- 7 open Rust PRs audited with `gpt-6.3-astra`. Every finding was checked by hand against the code at the audited head.
- Final verdict: **6 must-fix, 67 should-fix, 19 note** (92 findings kept).
- Must-fix items sit in two PRs only:
  - **#11321** (privacy writes): last night's 3 must-fixes are **still open**. All 3 reproduce on PGLite: a legitimate edit is refused on the segmented path and allowed on the inline path.
  - **#11554** (parity gate tightening): the new gate can still pass a served method with no successful comparison (3 concrete holes).
- #11319, #11445, #11507, #11508 and #11510 have **no must-fix** after verification.
- Astra rated 84 findings must-fix. Hand verification kept 6. The other 78 are true code facts that need malformed or extreme input, race timing, or only weaken a test oracle. They were downgraded, not dropped.
- **False positives dropped: 0.** Every finding checked was a true statement about the code. 8 findings were duplicates across Astra runs and were merged.
- Last night's must-fixes: 11319 F01-F04 closed; 11507 (text-rules) ASTRA-001 and ASTRA-003 closed; part7b F01-F05, F10, F13 closed; PROCESS ASTRA-01 closed on master (#11519). **Still open:** 11321 ASTRA-01/02/03; PROCESS ASTRA-02/03/04 (partly addressed by #11554); PROCESS ASTRA-05/06/07 (no PR in scope touches them).

We learned that Astra over-rates severity about 14 to 1 on parity work, but its code facts held up: 0 of 100 were false. You should fix the 3 segmented-edit refusals in #11321 and the 3 proof holes in #11554 before either lands, and treat the 67 should-fix items as a batch for the parity-edge follow-up.

## Snapshot and method

- Repository: `garrytan/gbrain`. `origin/master` = `6d413dd17d`.
- Model: `gpt-6.3-astra` through `codex exec`, reasoning effort high, one run per target (11510 split into Rust, TypeScript and tests runs). Each run worked in a read-only worktree; `git status` before and after each run was identical.
- Astra runs were static reads. Astra executed no tests.
- Hand verification: every finding was re-read at the cited file and line. For #11321, a local PGLite repro test exercised all three prior must-fixes (3 pass, each reproduces the defect; the test was deleted after the run).
- No-undo check: `bun scripts/check-master-preserved.ts --head <pr> --no-fetch` on each head.
- Merge check: `git merge-tree --write-tree origin/master <head>`.
- Source churn: merge-base..head numstat over rs/ts/tsx/js/mjs/cjs/sh/sql/py, excluding test/, tests/, fixtures/, docs/, internal/, plugins/, plugin/, plugin-variants/, templates/, changelog.d/, behavior-changes.d/, `*.generated.*` and `*.test|spec.*`. Embedded Rust `#[cfg(test)]` code and whole `*_test(s).rs` files were counted separately.

| PR | Audited head | Audit base | Behind master | No-undo | Merge vs master | GitHub state | Source churn |
|---|---|---|---:|---|---|---|---:|
| 11319 privacy reads | `38a02e6920` | incremental since `c78a61e7ea` | 9 | PASS 0/100 | CONFLICT: generated `plugins/gbrain-context-engine/index.js`, `src/core/ops/pages.ts`, `src/core/ops/search.ts`, `src/core/search/keyword-paging.ts` | dirty | 4263 (288 embedded Rust test lines) |
| 11321 privacy writes | `0e1a39d78d` | same head as last night; prior must-fixes re-checked | 41 | PASS 0/98 | CONFLICT: `docs/architecture/key-files/core-services-2-page-window.md`, generated plugin `index.js`, `src/core/persistence/page-append.ts`, `src/core/persistence/page-prepare.ts`, `test/postgres-unit-arms.txt` | dirty | 1801 |
| 11445 stale member | `4cff4fcdaa` | since `a7aae8aa18` (diff is a pure master merge, empty) | 8 | PASS 0/33 | CONFLICT only in generated plugin `index.js` | dirty | 188 |
| 11507 text-rules fixes | `596c185654` | whole PR, merge-base `60489e6678` | 7 | PASS 0/9 | clean | clean | 468 (81 embedded) |
| 11508 parity edge | `3e249eab26` | whole PR, merge-base `618c4a5766` | 1 | PASS 0/11 | clean | clean | 57 (39 embedded) |
| 11510 part 7b | `d84ec7baa9` (now `e938ee9b16`, see below) | incremental since `a8594f470d` | 0 at new head | PASS 0/21 (new head) | clean | blocked (CI running) | 14710 total; about 12533 without 2177 embedded Rust test lines; under the ~15K cap |
| 11554 parity gate | `570d38d825` | whole PR, merge-base `618c4a5766` | 1 | PASS 0/6 | clean | clean | 0 (tests, CI and docs only) |
| 11505 (held, status only) | `b6d99c1230` | not audited | 8 | not run | not run | clean | not counted |

11510 moved during the audit: `e938ee9b16` adds a master merge and `72025541a7`, which changes 3 test stubs only (`test/extract-facts-fence-failure-health-8758.test.ts`, `test/outside-wave-1e-small-fixes.test.ts`, `test/sources.test.ts`). No product source changed, so every 11510 finding below still applies to the new head.

CI check runs at audit time (no failed runs on any head):

| PR | Success | Skipped | Cancelled | In progress | Queued |
|---|---:|---:|---:|---:|---:|
| 11319 | 283 | 63 | 0 | 0 | 0 |
| 11321 | 3 | 2 | 1 | 0 | 0 |
| 11445 | 50 | 43 | 2 | 0 | 0 |
| 11507 | 35 | 34 | 6 | 0 | 0 |
| 11508 | 200 | 68 | 8 | 2 | 0 |
| 11510 (`e938ee9b16`) | 18 | 38 | 4 | 17 | 5 |
| 11554 | 85 | 63 | 8 | 131 | 2 |
| 11505 | 209 | 57 | 4 | 0 | 0 |

## Severity rubric

- **must-fix:** a correctly shaped input that production or a caller can reach gives a wrong answer, a write the reference refuses (or a refusal of a write the reference allows), or a data or privacy problem. A gate PR that fails its own claimed guarantee in a concrete case is also must-fix.
- **should-fix:** a divergence only for malformed or extreme inputs (NUL bytes, values at or past 2^53 or int4/int8 limits, non-canonical spellings, arrays of about a million items); a race that needs concurrent timing; an error-code-only difference; a typed refusal of the wrong class; a test-oracle gap that hides no verified product defect; a doc overclaim.
- **note:** unreachable or internal behavior, documented or deferred differences, or cases where the reference engines disagree among themselves.

Precedent from last night's audit was kept: a directly reachable, correctly shaped input that gives an untyped error is must-fix; bigint and safe-integer validation gaps are should-fix.

## Counts

| Target | Astra findings | Astra must / should | Final must / should / note | Merged duplicates | Dropped as false |
|---|---:|---|---|---:|---:|
| pr-11319 | 9 | 6 / 3 | **0 / 7 / 2** | 0 | 0 |
| pr-11321 | 3 (prior items re-checked) | 3 / 0 | **3 / 0 / 0** | 0 | 0 |
| pr-11445 | 0 (empty diff, not run) | 0 / 0 | **0 / 0 / 0** | 0 | 0 |
| pr-11507 | 5 | 4 / 1 | **0 / 2 / 3** | 0 | 0 |
| pr-11508 | 9 | 6 / 3 | **0 / 5 / 4** | 0 | 0 |
| pr-11510 | 56 (Rust 15, tests 19, TypeScript 22) | 50 / 6 | **0 / 45 / 3** | 8 | 0 |
| pr-11554 | 18 | 15 / 3 | **3 / 8 / 7** | 0 | 0 |
| **Total** | **100** | **84 / 16** | **6 / 67 / 19** | **8** | **0** |

## Top must-fix items

1. pr-11321 ASTRA-01 — `src/core/persistence/page-edit.ts:1667` — a dash-only timeline bullet ending at the 4096-unit carry boundary is read as citing `notes/not-a-page`, so a legitimate segmented edit is refused while the inline path allows it.
2. pr-11321 ASTRA-02 — `src/core/persistence/page-edit.ts:1732` — the segmented scanner charges the summary against the 8192-unit source limit before it sees the delimiter, so a long-summary bullet is refused as "citation line too long" while the inline path allows it.
3. pr-11321 ASTRA-03 — `src/core/persistence/page-edit.ts:1686` — dropping a long prose prefix loses the line-continuation state, so a bullet-shaped suffix at a forced segment cut is read as a citation and the edit is refused while the inline path allows it.
4. pr-11554 PROOF-01 — `test/engine-parity/method-proof.ts:59` — a refusal-only call counts as "refused", not "unproven", so served `releaseCycleLock` passes with zero successful comparisons.
5. pr-11554 PROOF-02 — `test/engine-parity/harness.ts:555` — the accepted-capability set is the union over every reached member, so a served method that newly refuses its own capability still passes.
6. pr-11554 CLI-01 — `test/rust-cli-parity-compare.ts:220` — a globally unsupported member such as `executeRaw` is accepted for every command, so any command can lose Rust support without a failure.

## Last night's must-fix status (in-scope targets)

| Prior item | Target | Status | Evidence |
|---|---|---|---|
| F01 U+0085-only query dropped | pr-11319 | CLOSED | `f4495dea28` |
| F02 overlapping keyword-window modes | pr-11319 | CLOSED for the adapter (`src/core/rust-engine/store-members/keyword.ts:238-241` now matches SQL precedence); native residue kept as note F06 | `f4495dea28` |
| F03 getOnThisDay rejects ignored options | pr-11319 | CLOSED | `f4495dea28` |
| F04 stale scores kept on missing replacement | pr-11319 | CLOSED | `9c63536321` |
| ASTRA-01 dash-only bullet at carry boundary | pr-11321 | **STILL OPEN** (reproduced) | head unchanged `0e1a39d78d` |
| ASTRA-02 summary charged before delimiter | pr-11321 | **STILL OPEN** (reproduced) | head unchanged |
| ASTRA-03 continuation state lost | pr-11321 | **STILL OPEN** (reproduced) | head unchanged |
| ASTRA-001 non-JS number spellings in insertFacts warnings | text-rules (pr-11507) | CLOSED | `60f167e44a` (`js_number.rs`; 476 fixture entries checked) |
| ASTRA-003 unrepresentable searchVector pagination | text-rules (pr-11507) | CLOSED for the empty-page defect; residual refusal-class gaps are ASTRA-006/009 below | `80c3f109f6` |
| F01, F02, F03, F04, F05, F10, F13 | part7b (pr-11510) | CLOSED (all 7) | `808d056e82`, `9145ff45d9` + `f1b1f76775`, `59d06d6ca5`, `1bd6ab6112`, `fadb53eb87`, `9145ff45d9`, `702732ad4c` |
| PROCESS ASTRA-01 PR addon job tested the synthetic merge | process | CLOSED on master | `ebfe2c7ed4` (#11519) |
| PROCESS ASTRA-02 coverage accepts refusal-only evidence | process | **STILL OPEN** (partly addressed by #11554; see PROOF-01/02) | |
| PROCESS ASTRA-03 CLI byte drift accepted | process | **STILL OPEN** (partly addressed by #11554; see CLI-07) | |
| PROCESS ASTRA-04 a command can lose Rust support silently | process | **STILL OPEN** (partly addressed by #11554; see CLI-01) | |
| PROCESS ASTRA-05 master-preservation check not required | process | **STILL OPEN** | master ruleset required contexts: contributor-gate, typecheck, verify, gitleaks, semgrep, dependency-audit, keyless, executed-receipts, stress-changed-tests, rust-addon-required; no preservation context |
| PROCESS ASTRA-06 no gate on open must-fix reviews | process | **STILL OPEN** | `scripts/fix-wave-gate.ts` on master has no review-state check |
| PROCESS ASTRA-07 no required source-churn gate | process | **STILL OPEN** | `.github/workflows/rust-addon-required.yml` on master has no churn accounting |

Last night's other targets (11476, 11480, lint-ratchet, mu-r18, part8, part9-handoff) are not in today's scope: 11476 and 11480 are merged, and the rest have no open PR in this set.

---

## pr-11321 — privacy writes (head `0e1a39d78d`)

The head did not change since last night. All three prior must-fixes were re-checked with a PGLite repro that compares the inline classifier (`hiddenCitationSources`) with the segmented path (`createSegmentedPage` + `splicePage` + `assertSegmentedCitationsReadable`) for a non-owner legacy-token writer.

| ID | Location | Repro input | Inline | Segmented | Control |
|---|---|---|---|---|---|
| ASTRA-01 must-fix | `src/core/persistence/page-edit.ts:1667` | dash bullet padded to 4095 + `- notes/not-a-page` | no hidden citation | `edit_protected_span: This page cites a page this connection cannot read` | pipe separator: inline sees `notes/not-a-page`, segmented refuses (agree) |
| ASTRA-02 must-fix | `src/core/persistence/page-edit.ts:1732` | `-` + 1048575 pad + `**2026-12-10** \| notes/public — ` + 9000 x | no hidden citation | `edit_protected_span: This page holds a citation line too long for this connection` | 10-character summary: both allow |
| ASTRA-03 must-fix | `src/core/persistence/page-edit.ts:1686` | 1048576 x + `- **2026-12-10** \| notes/not-a-page — ordinary text` (no newline) | no hidden citation | `edit_protected_span` (cites unreadable) | same text with a newline: both see the citation |

Astra's re-check agrees: all three STILL_OPEN, no new findings. Limits: only 6 CI checks ran on this head (3 success, 2 skipped, 1 cancelled "Rust master preserved (base)"), so there is no full CI evidence. The PR is 41 behind master and conflicts in 5 files.

## pr-11554 — parity gate tightening (head `570d38d825`)

Must-fix:
- **PROOF-01** `test/engine-parity/method-proof.ts:59` (logic at lines 51-52). A call that only refuses counts as "refused", not "unproven". Concrete case: `releaseCycleLock` is served and has 1 case (`test/engine-parity/coverage.tsv:1224`). That case (`test/engine-parity/cycle-locks.test.ts:126-140`) refuses at `readCycleLocks` (refuses `minion_queue`) through `holderOf` before any assertion, so the method passes with no successful comparison.
- **PROOF-02** `test/engine-parity/harness.ts:555` (set built at lines 533-539). The accepted refusal capabilities are the union over every reached member, including the served member's own capability. A served method such as `getPage` can newly refuse its whole capability and still pass.
- **CLI-01** `test/rust-cli-parity-compare.ts:220` (lines 220-225). A member that is unsupported everywhere, such as `executeRaw` (`raw_sql`), is accepted for every command, so any command can lose Rust support silently.

Should-fix:
- **PROOF-03** `test/engine-parity/method-proof.ts:48` — no reconciliation with the served inventory; `purgeStaleAppliedCaptures` has 0 cases (`coverage.tsv:1341`). Its Rust stub `async () => 0` is documented in `op-checkpoint.ts`.
- **PROOF-04** `test/engine-parity/method-proof.ts:51` — a call whose return value is thrown away still earns credit (`test/engine-parity/timeline-reads.test.ts:211-214`, `test/engine-parity/slug-normalize.test.ts:405-408`).
- **PROOF-05** `test/engine-parity/harness.ts:404` — the proof is skipped unless `rustReached === registered`, and the CI verdict still accepts the run.
- **CLI-02** `test/rust-cli-parity.serial.test.ts:242` — the mirror fallback counts matching failures as equal.
- **CLI-07** `test/rust-cli-parity-compare.ts:121` — stderr of a successful command is ignored, including degraded markers.
- **CLI-10** `.github/workflows/rust-engine.yml:123` — path filters (lines 123-124) omit `test/rust-cli-parity-compare.ts` and `test/rust-cli-parity-option-refusals.ts`.
- **DOC-01** `changelog.d/rust-engine-parity-gate-tightening.md:6` — says the check fails "when a listed refusal no longer happens", but the stale check covers only the option list.
- **CASE-01** `test/engine-parity/needs-rederive-pages.test.ts:363` — the raw payload is reduced to counts or sources before comparison.

Notes:
- **PROOF-06** `test/engine-parity/method-proof.ts:45` — unknown or fixture helpers such as `openStore` earn credit.
- **CLI-03** `test/rust-cli-parity-compare.ts:133` — `/member=(\S+)/` has no word boundary.
- **CLI-04** `test/rust-cli-parity.serial.test.ts:112` — `RUST_ENGINE_MEMBERS['constructor']` resolves through the prototype (`rust-arm.ts:33`); contrived.
- **CLI-05** `test/rust-cli-parity-compare.ts:79` — key and shape normalization is broad.
- **CLI-06** `test/rust-cli-parity-compare.ts:32` — `expertise` is tolerated although it is deterministic (`log1p`).
- **CLI-08** `test/rust-cli-parity.serial.test.ts:244` — output is compared as decoded text, not bytes.
- **CLI-09** `test/rust-cli-parity-option-refusals.test.ts:52` — the negative control is weak.

CI on this head was still running at audit time (131 in progress, 2 queued).

## pr-11319 — privacy reads (head `38a02e6920`, incremental since `c78a61e7ea`)

All 4 prior must-fixes are closed (table above). New findings, all true, none must-fix:

Should-fix:
- **F05** `rust/crates/gbrain-store/src/facts/privacy.rs:526` — the new `source_mention_check` validates the floor even when the policy is None, and its message (`sourceMentionFloor: "x" names no trust tier`) differs from SQL's `TrustFloorError` (`minTrust: ...`). Production passes only valid tiers (`timeline-quote.ts:24-31`).
- **F07** `src/core/search/keyword-rescore.ts:31` — the CJK rule now keys on `opts.rankQuery ?? rankQuery`, while `src/core/types.ts:1408` says rankQuery is ignored on the CJK path. Production `aliasRankQuery` includes the phrase, so the common path agrees; a caller that mixes a CJK query with an ASCII rankQuery (or the reverse) diverges.
- **F08** `src/core/search/keyword-rescore.ts:31` — `rankQuery: ''` is used as the rescoring query, while SQL and Rust treat it as absent (`pglite-engine.ts:1688`), so changed-text rows are dropped. `aliasRankQuery` never yields `''`.
- **F09** `test/hidden-citation-allowed-writer.test.ts:84` — in `save()`, `const CITE = cite` shadows the constant but `SECRET` is not in `PRIVATE_CITE`, so the granted "exact" edit has `old_text === new_text` and the postcondition accepts an unchanged page.
- **F10** `test/engine-parity/source-mention-existence.test.ts:66` — `shown()` discards order and multiplicity.
- **F11** `test/engine-parity/remote-keyword-visible.test.ts:227` — every non-parent ID maps to `'other'`.
- **F12** `test/search-keyword-visible-statements.test.ts:70` — the hybrid count test discards the response.

Notes:
- **F06** `rust/crates/gbrain-store/src/keyword/readable_score.rs:52` (with `page_search.rs:234`) — the native API still puts `readable` before `match_texts`; the TS adapter matches SQL and no production caller mixes windows.
- **F13** `src/core/types.ts:1841` (with `engine.ts:2352`) — the `getOnThisDay` signature lacks `hideSourceMentions` / `sourceMentionFloor`.

The PR is 9 behind master and conflicts in 4 files (one generated).

## pr-11510 — part 7b (audited `d84ec7baa9`; findings apply to `e938ee9b16`)

All 7 prior must-fixes are closed. Astra rated 50 of 56 findings must-fix. Each was verified by code read. None meets must-fix: each needs malformed or extreme input, concurrent timing, a read-only transaction that production does not use, or only weakens a test oracle. 8 cross-run duplicates were merged (noted inline).

### Rust store (should-fix)
- **R01** `rust/crates/gbrain-store/src/generations.rs:471` — int8 accepts `-(2**63)`, and 2^62 differs by 96 from the JS-decimal bind.
- **R02** `rust/crates/gbrain-store/src/repair_attribution.rs:319` — the fill skips `no_nul_pg` on `source_ids`, so it writes where SQL gives 22021.
- **R03** `rust/crates/gbrain-store/src/trust/belief_purge_mirror.rs:227` — the coverage reads (also line 242) add a `subject_key = COVERAGE_KEY` prefix that SQL lacks.
- **R04** `rust/crates/gbrain-store/src/facts/conversation_reads.rs:752` — a NULL fact with a NULL source emits a row SQL drops.
- **R05** `rust/crates/gbrain-store/src/facts/conversation_reads.rs:726` — no NUL check on the facts, visibilities, entitySlugs and sources arrays.
- **R06** `rust/crates/gbrain-store/src/trust/belief_purge_mirror.rs:214` — `request_uuid` accepts canonical spelling only; returns `invalid_argument` where SQL gives 22P02.
- **R07** `rust/crates/gbrain-store/src/persistence/failed_write_scans.rs:254` — same as R06 through `uuid_param` (`persistence.rs:384-389`; also line 300).
- **R08** `rust/crates/gbrain-store/src/pg_input.rs:91` — `'2026-01-01 00:00:00 GMT'` gives `unmodeled_input`; `src/core/rust-engine/store-errors.ts:112-114` maps that to capability-missing only for `listEffectRecoveries`, which contradicts `rust/docs/store/takes.md:131`.
- **R09** `rust/crates/gbrain-store/src/facts/repair_home.rs:174` — `'1 hour 2'` gives `unmodeled_input`; same leak as R08.
- **R10** `rust/crates/gbrain-store/src/facts/unwithdrawn_restore_write.rs:175` — a negative ID returns false inside a read-only transaction, while SQL gives 25006.
- **R11** `rust/crates/gbrain-store/src/persistence/failed_write_scans.rs:119` — `as_object().contains_key("kind")` is not jsonb `?`, which also matches array elements.
- **R12** `rust/crates/gbrain-store/src/persistence/failed_write_scans.rs:122` — a JSON null intent is treated as SQL NULL.
- **R13** `rust/crates/gbrain-store/src/facts/generations.rs:93` — a preimage `{"id":null}` gives 22P02 and aborts the scan.
- **R14** `rust/crates/gbrain-store/src/page_ops/relational.rs:79` — a NUL slug gives `invalid_argument`, and source filters are not NUL-checked.
- **R15** `rust/crates/gbrain-store/src/persistence/worktrees.rs:1172` — the manifest is emitted in insertion order, not jsonb key order; the consumer reads only `.digest`.

### TypeScript adapters and repair code (should-fix)
- **TS-T01** `src/core/rust-engine/store-members/part7b-7375-t.ts:24` — a caught integer-bind refusal (`checkPgIntegers`, 22P02) leaves the Rust transaction committable; Postgres aborts it (25P02). Needs a malformed argument plus a caller that catches and continues.
- **TS-T03** `src/core/repair/failed-writes.ts:285` — on Rust, the replay walk reads each attempt with its own snapshot (`Promise.all` of `readWriteRequestRowByRequestId`) where SQL uses one `ANY($1::uuid[])` read; a concurrent commit between reads can split the verdict.
- **TS-T04** `src/core/source-incarnations.ts:8` — source incarnations are read one source at a time (all engines), so a preview hash can bind a pair that never coexisted under concurrent replacement; master used one `ORDER BY id` statement.
- **TS-T05** `src/core/repair/frontmatter.ts:268` — live and deleted origin maps now come from two reads (`listPagesByOriginPath`, then `listFileTombstones`); a restore between them can drop a page from both maps.
- **TS-T06** `src/core/repair/frontmatter.ts:274` — deleted slugs are sorted with JS `<` (UTF-16 code units) where master used SQL `ORDER BY slug`; for slugs mixing U+E000-U+FFFF and supplementary characters, the first deleted page named in the refusal changes (still a refusal).
- **TS-T07** `src/core/repair/frontmatter.ts:236` — checkout paths are read per source, separate from incarnations; a concurrent path swap can scan one checkout twice.
- **TS-T08** `src/core/repair/purged-page-facts.ts:86` — `countPurgedPageFacts` is not in the doctor deadline set in `src/core/statement-deadline.ts`, so on Postgres the doctor check loses the statement timeout master's `executeRaw` call had.
- **TS-T09** `src/core/rust-engine/store-members/part7b-7375-f.ts:20` — the Rust fence reads skip `throwIfRequestAborted`, which the SQL facades call (`src/core/engine-sql/abort-aware.ts:22`); an already-aborted request still runs the scan.
- **TS-T10** `src/core/rust-engine/store-members/part7b-7375-f.ts:16` — `listContactRowPages` accepts a NUL source ID and returns [], where SQL gives 22021.
- **TS-T11** `src/core/rust-engine/store-members/part7b-7375-r.ts:42` — request lookups reject hyphen-less and brace UUID spellings Postgres accepts, and give `invalid_argument` instead of 22P02 for malformed IDs (merges tests-T05, the documented unprobed brace spelling at `test/engine-parity/part7b-7375-f.test.ts:275`).
- **TS-T13** `src/core/rust-engine/store-members/part7b-7375-s.ts:63` — `listAccessReaderDrift` ignores its numeric cursor, so 1.5 or 2147483648 succeed with [] where SQL gives 22P02 or 22003.
- **TS-T16** `src/core/rust-engine/store-members/part7b-7375-f.ts:31` — `listPageTruths` checks the JS safe-integer range, not int4; 2147483648 returns a missing page where SQL gives 22003.
- **TS-T18** `src/core/rust-engine/store-members/transactions.ts:64` — the `enable_nestloop` emulation accepts only `on`/`off` and throws an uncoded Error for `false`, `0`, `true` or `1`; production passes the value `readPlannerNestLoop` returned, which is `on` or `off`.
- **TS-T19** `src/core/rust-engine/store-members/part7b-7375-r.ts:21` — `writeRepairCursor` with a NUL in the record gives `invalid_argument`, where SQL's jsonb conversion gives 22P05.
- **TS-T22** `src/core/rust-engine/store-members/part7b-74-c2.ts:29` — `checkPgIntegers('int8', ...ids)` spreads the whole ID array; on Bun 1.4.5 a 1,000,000-item spread throws `RangeError: Maximum call stack size exceeded` (500,000 works). Same pattern at `part7b-7375-p.ts:33` and `:73`; the reachable caller is `src/core/repair/extractor-facts.ts:214`, which would need about a million fact IDs in one approved set. Extreme input, so should-fix, not must-fix.

### Tests and docs (should-fix)
- **tests-T01** `test/engine-parity/part7b-7375-p-rust-adapter.test.ts:54` — pins `Math.floor(before)`, but SQL `::bigint` rejects 9.9 (merges TS-T14, `src/core/rust-engine/store-members/part7b-7375-p.ts:95`).
- **tests-T03** `test/engine-parity/part7b-74-a2.test.ts:106` — `return driver ? '22008' : 'resolved'` turns any Postgres success into 22008.
- **tests-T06** `test/engine-parity/part7b-7375-s.test.ts:220` — only `id: publication` is probed; an empty `id: ''` is "absent" on SQL (`src/core/engine-sql/part7b-7375-s.ts:160`) and an invalid UUID on Rust (merges TS-T12, `src/core/rust-engine/store-members/part7b-7375-s.ts:59`).
- **tests-T07** `src/core/rust-engine/store-members/part7b-7375-f.ts:11` — `whole()` clamps negative or fractional limits that SQL rejects (merges TS-T15, same file line 26).
- **tests-T08** `test/part7b-7375-s-rust-adapter.test.ts:53` — pins a clamp at `0xffff_ffff`; SQL has no upper clamp (merges TS-T17, `src/core/rust-engine/store-members/part7b-7375-s.ts:12`).
- **tests-T09** `test/engine-parity/part7b-review-a-nul-reads.test.ts:109` — `listFailedWriteRequests` is not in the NUL case, and Rust (`repair_failed_writes.rs:128-146`) does not NUL-check its text arrays.
- **tests-T11** `test/engine-parity/part7b-74-b.test.ts:129` — returns `reference` for Postgres after the collation check.
- **tests-T12** `test/engine-parity/part7b-7375-s.test.ts:198` — compares messages only, and line 96 uses `catch { refused = true }`.
- **tests-T13** `test/engine-parity/part7b-7375-f.test.ts:138` — sorts bodies and IDs independently.
- **tests-T14** `test/engine-parity/part7b-7375-r.test.ts:481` — `idIsPage` accepts either page.
- **tests-T15** `test/part7b-7375-r-master-sql-pin.test.ts:88` — checks only `toContain('CROSS JOIN LATERAL')` and parameters, while `test/helpers/postgres-engine-sql-cases.ts:282-283` claims exact master SQL is pinned.
- **tests-T16** `test/part7b-7375-p-master-sql-pin.test.ts:154` — the expected statement is derived from `first.calls[0].text`, so the pin is self-referential.
- **tests-T17** `test/engine-parity/part7b-7375-r.test.ts:340` — attribution readback compares IDs and counts, not the written principal fields.
- **tests-T18** `test/engine-parity/part7b-72-a.test.ts:601` — accepts `{ rejected: true, code: null }` for any uncoded error.
- **tests-T19** `changelog.d/vorflux-part7b.md:1` — promises "the same answers as PGLite and Postgres" and line 8 says "all three engines run the same statements", while `test/engine-parity/part7b-76.test.ts:140-145` documents a Postgres-only 22008 substitution.

### Notes
- **tests-T02** `test/engine-parity/part7b-7375-t.test.ts:238` — the `readConfigForUpdate` lock check runs on Postgres only, and the Rust member reads with `getConfig` (`src/core/rust-engine/store-members/part7b-7375-t.ts:39`); in a read-only transaction Rust succeeds where SQL gives 25006. The only production caller (content-receipt-root apply) runs in a writable transaction (merges TS-T02).
- **tests-T04** `test/engine-parity/part7b-7375-s.test.ts:254` — `listAccessReaderDrift` returns [] by documented design.
- **tests-T10** pre-existing master SQL `ORDER BY slug` / `ORDER BY id` without `COLLATE "C"` (master `src/core/repair/*.ts`), so Postgres order depends on database collation while Rust uses byte order (merges TS-T20 `src/core/rust-engine/store-members/part7b-7375-s.ts:41` and TS-T21 `src/core/rust-engine/store-members/part7b-7375-s.ts:72`). The reference engines disagree among themselves here.

Churn: 14710 source lines over 265 files, of which 2177 are embedded Rust test code, so about 12533 non-test source lines; under the ~15K cap. CI on `e938ee9b16` was still running at audit time.

## pr-11508 — parity edge follow-up (head `3e249eab26`)

Hash and NaN work is deferred to branch `rust-engine/content-hash-dual-tombstone` (`79dc425860`).

Should-fix:
- **HASH-PIN-SELF** `test/engine-parity/edge-inputs.test.ts:142` — the SQL branch of `ownHash` calls production `contentHash`, so the pin is self-referential.
- **PURGE-ERROR-DROPPED** `test/engine-parity/edge-inputs.test.ts:650` — substring check only; SQL gives P0001 and Rust gives `purged_content`, which is absent from `test/rust-expected-divergence/typed-error-codes.tsv`.
- **FANOUT-PG-ORACLE** `test/engine-parity/links.test.ts:681` — after membership, length and uniqueness checks, the oracle returns the model instead of the actual result.
- **EMPTY-WHITESPACE-COVERAGE** `test/engine-parity/edge-inputs.test.ts:325` — with `rust/crates/gbrain-store/src/pages.rs:580-581` (`blank()` = Rust `trim()`, pre-existing): a BOM-only body overwrites real content on Rust while SQL `isBlankBody` refuses it, and the reverse holds for U+0085. Adjacent gap in the Rust data-loss guard; needs an unusual body.
- **TAG-ORDER-ORACLE** `test/engine-parity/edge-inputs.test.ts:464` — the comment says PGLite orders by code unit; PGLite `ORDER BY tag` is byte order (U+FF21 before the emoji) while the Rust adapter uses JS `tags.sort()`.

Notes:
- **PURGE-DIFFERENT-INPUTS** `test/engine-parity/edge-inputs.test.ts:647` — each arm seeds its own hash, so a SQL-tombstoned page with tags U+FF21 and U+1F600 is accepted by Rust; deferred to the hash branch.
- **EMPTY-BOM-LENGTH** `rust/crates/gbrain-store/src/pages.rs:1314` — PGLite drops a leading BOM, so PGLite and Postgres disagree; Rust matches Postgres.
- **NAN-FACT-ID-GAP** `test/engine-parity/edge-inputs.test.ts:498` — the SQL sequence advances on a rejected NaN insert; deferred.
- **FANOUT-ROW-INCOMPLETE** `test/engine-parity/links.test.ts:566` — `canonical_chunk_id` is omitted.

## pr-11507 — text-rules fixes (head `596c185654`)

Both prior must-fixes are closed. Remaining findings:

Should-fix:
- **ASTRA-006** `rust/crates/gbrain-store/src/vectors.rs:487` — `offset_form` ignores the scope share, so a scoped fractional offset (1.5) says `integer` where the SQL scope scan says `bigint`; contradicts the doc's "up to the sum all engines agree".
- **ASTRA-009** `test/engine-parity/search.test.ts:411` — the oracle records only messages, so `invalid_argument` and SQLSTATE 22023/22P02 are lost.

Notes:
- **ASTRA-007** `rust/crates/gbrain-store/src/vectors.rs:541` — `hnsw.max_scan_tuples` is modeled unconditionally; SQL sets it only on pgvector 0.8+, so the reference varies by version.
- **ASTRA-008** `rust/crates/gbrain-store/src/vectors.rs:1451` — refusal precedence differs when both the query (NaN) and the offset are invalid.
- **ASTRA-010** `rust/docs/store/vectors.md:129` — the stated reason is wrong: a type filter always disables the walk, though the scope scan still applies `max_scan_tuples`.

## pr-11445 — stale member (head `4cff4fcdaa`)

The only change since the last audit (`a7aae8aa18`) is a master merge (parents `a7aae8aa18` and `1cbb948a85`), so the incremental diff is empty and there are no new findings. Last night it had 0 must-fix. It is 8 behind master and conflicts only in the generated `plugins/gbrain-context-engine/index.js`.

## pr-11505 — held (status only)

Open, mergeable state clean, CI green (209 success, 0 failed), 8 behind master. Not audited, by request.

## Limits

- Astra executed no tests. Only #11321's prior must-fixes were executed (local PGLite). All other verdicts are from code reads.
- The Bun spread limit for TS-T22 was measured locally on Bun 1.4.5; it was not run through the adapter.
- #11321 has only 6 CI checks on its head. CI for #11510 (`e938ee9b16`) and #11554 was still running at audit time; no head had a failed check.
- #11510 moved during the audit. The new commits change 3 test stubs and merge master; no product source changed, so the findings were not re-run.
- Race findings (TS-T03, TS-T04, TS-T05, TS-T07) are static: no interleaving was executed.
- PROCESS ASTRA-05/06/07 were re-checked only against master's required contexts and the named files; no ruleset history was reviewed.
