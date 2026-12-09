> FINAL READY whole5b-C1a: pushed2f71971724 contains master72d115ef23. See [FINAL-C1A.md](FINAL-C1A.md) for exact gaps, source accounting, final gates and caller-frame evidence. Later entries below are historical.

> FINAL C1a DECISION: clean master merge09585b17ba stays local. Postgres doctor JSON caller-frame differs from accepted head; human text/order unchanged. Final census not run. See [FINAL-C1A.md](FINAL-C1A.md).

> READY checkpoint: 54140e72882ba6624f8a7b4d22e28eac28975cef. Full census2743pass0fail; verify111pass0fail1selfskip; no-undo0/32. Read [RECEIPT-PLACEMENT.md](RECEIPT-PLACEMENT.md) for four-way per-file trials and owner follow-ups.

> Current: product a75ffbe0e4, BLOCKED on augmentation-aware census reader decision. Read [RECEIPT-PLACEMENT.md](RECEIPT-PLACEMENT.md). Integrated verify green; doctor output checks 11/11.

> Latest receipt placement: [RECEIPT-PLACEMENT.md](RECEIPT-PLACEMENT.md). Product a95d78101c is pushed. Ember approved placement; 52 own-block trial checks pass. Final census/verify and human-text checks pending.

> Latest receipt work: [RECEIPT-CHECKPOINT.md](RECEIPT-CHECKPOINT.md). Product 4105e3f39b is pushed, not READY; own-hunk placement decision pending.

> Superseded checkpoint: read [CONTINUATION-2026-12-09.md](CONTINUATION-2026-12-09.md) first. Product now 94dcc3ef4b; final verify and census green. Receipt lifecycle decision pending.

# C1a rotation checkpoint

## Heads and status
- Product: `vorflux/part5b-c1a` at `523c14d3b3818c1c6b85df18822a0353a4ebdc79` (pushed).
- Bump member commit: `eba73857b3fd7631ba0a6aa679a8cc6b60c4e391`; remains an ancestor.
- Base: `51fe4d369b51d9c2c51132bb19cc2054925260bb`.
- Updated part 5 head: `54a7a72451f683fd828a0ec0196ddaa0eededb93`.
- Its required plain `git merge --no-ff` is ALREADY DONE: merge `ca7f314c99`.
- Product worktree clean. No PR, merge-to-master, auto-merge or CI dispatch.
- This is READY-for-rotation only, NOT acceptance-ready C1a.
- Owner build ruling covered planning; do not re-plan approved work.
- Read `/memory/knowledge/garry-tan/when-working-for-garry-tan.md` before work.
- Report only READY, BLOCKED, DECISION, DONE; TL;DR first, link last. No Slack or messages to others.
- Push only approved product/handoff branches; never force/rebase/amend/stash. Use plain no-ff integration merges.

## Rulings (the lane owner's, not Garry's)
- EMBER-5b-plan: 55 C1=true members, slices 01..04, source cap about 15K, test populated parity/fail-first.
- EMBER-part6-missing-three-owner: bumpPageRetrievals first, done at eba73857b3.
- EMBER-5b-ceiling-down: only minions/queue.ts ceiling decreases to 2259, no raises. Applied ac7c352027.
  admitJob was integrated earlier; guard passed at ac7c352027. These are separate commits, not one atomic commit.
- EMBER-5b-mention-order: case (i). Preserve Postgres SQL locale order; PGLite/Rust byte order exact.
  Fixture PGLite/Rust: a-10, a-2, a0, a10, a2, acme-b, acme-example, acme2.
  Fixture Postgres: a0, a-10, a10, a-2, a2, acme2, acme-b, acme-example.
  Named reorder inventory: internal/docs/research/rust-engine/reordered-lists.tsv. Exact test compares PG set too.
- EMBER-5b-consumer-gaps: no consumer storage here. Three typed refusals, no silent empty/no-op.
- EMBER-5b-held-pages-gap: remove zero held-count stub, exact refusal + fail-first pin, no held storage.
- EMBER-5b-effect-recoveries-gap: native empty recovery list becomes UNMODELED_INPUT; adapter maps exact typed refusal.
  Public legacy caller refuses raw_sql; no recovery storage. Native Rust unit assertion NOT RUN.
- Rotation authorized; do not start queued receipt sub-slice before rotation.

## Named gaps (5 accepted, 1 unfinished)
- probeLiveConsumerRows: consumer registry: later 5b slice, not C1a.
- renewConsumerRow: consumer registry: later 5b slice, not C1a.
- deleteConsumerRow: consumer registry: later 5b slice, not C1a.
- countEmbeddingHeldPages: embedding-held pages: later 5b slice, not C1a.
- listEffectRecoveries: effect recovery worktree: later 5b slice, not C1a.
- listFactQuotedPageMatches: unfinished WIP; requires completing native + TS routes, parity and registrations.
- Product gap table: internal/docs/research/rust-engine/c1a-gaps.tsv (five accepted gaps).
- Shared setup receipt still refuses at sharedSkillSourcePolicy raw read outside selected members.
- Remote MCP Rust access_control gate and unknown `init --rust` flag remain out of scope.
- 49 selected members wired, not 55 complete; final integrated acceptance gates not green.

## Sweep (all 55)
- Exact list: selected55.tsv / sweep55.tsv in this handoff branch. unswept: none.
- Corrected held stub: src/core/rust-engine/store-members/retrieval-coverage.ts:33 (pre-fix).
- Corrected recovery stub: rust/crates/gbrain-store/src/persistence/effect_scans.rs:153-165 (pre-fix).
- Three earlier consumer stubs removed from store-members/persistence.ts:212-219 (pre-fix).
- No other unconditional placeholder found. This is a placeholder sweep, not full semantic parity verification.

## Current checks and honest losses
- Final standalone `bun run typecheck`: PASS after removing premature facts facades and two typed caller fixes.
- Final focused refusal/inventory suite: 16 pass, 0 fail.
- regen:all --goldens: PASS.
- no-undo against origin/master 60cf0822f59f417d244544daca97fbeabc3ea5ce: PASS (0/30).
- Earlier integrated parity: 32 pass, 0 fail; Rust 31 equal + 1 existing setup-policy refusal.
  This includes the now-removed consumer cases, so do not reuse as final coverage.
- Later delivery/coverage batch: 20 pass, 0 fail; includes held empty case before its removal.
- Final verify: 106 pass, 5 fail, 1 self-skip, elapsed 58s. Typecheck passed in that verify.
  1 orphan-modules: stale allowlist entry engine-sql/retrieval-coverage.ts.
  2 module-size: engine.ts 3702 > ceiling 3701. Remove a line or extract; do not raise ceiling.
  3 silent-read-catches: eight stale rows after moves (ops/search and search/projection-readiness/retrieval-coverage).
  4 raw-sql: effect-recovery-scan.ts restored raw call needs its BASE allowance restored (0 -> original 1).
  5 engine-sql-dynamic: 14 findings in retrieval-coverage.ts composed placeholders and slug-spellings.ts trustedSql.
  Fix code using sqlFragment/approved constant composition; do not exempt or weaken guard.
- Census before later fixes: 2738 pass, 5 fail, 53 skip, 47 todo; 2843 tests/197 files, exit 123.
  Three failures were stale classification/export goldens (regenerated later).
  Mode-reader and true-up-site inventories were fixed later (focused guards pass); census NOT rerun.
- Native recovery test unrun; addon must rebuild before native refusal verification.
- Generated plugin bundle has generator-produced whitespace; do not trim it by hand.
- Raw logs are not durable delivery; summaries and source/tests are durable. Slice reports included as working evidence.

## Next commands (repository root)
```sh
bun install
CARGO_TARGET_DIR=/var/tmp/cargo-5b-c1a bun run rust:build
bun run typecheck
bun run verify
bash scripts/ci-census-tests.sh --run
bun test test/effect-recoveries-gap.test.ts test/consumer-registry-refusal.test.ts test/embedding-held-pages-refusal.test.ts test/part5-rule409-surface-absence.test.ts test/rust-engine-member-access.test.ts
bun run regen:all --goldens
```
- Set up isolated Postgres 17 + vector on port 55432, db gbrain_test, en_US.UTF-8.
- Three-arm env: DATABASE_URL=postgresql://postgres@127.0.0.1:55432/gbrain_test
  GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1.
- Use test/engine-parity/*.test.ts explicit file args, never unbounded bun test.
- Redirect test output to /var/tmp files first, retain exit code; do not pipe tests through head/tail.
- Run typecheck without concurrent Cargo/test sweeps. Machine has 8 CPUs/30GB RAM.
- Before pushing, check remote part5-pr; merge moved head ONCE with --no-ff, never rebase.
- No-undo runner included; replace with latest origin/master copy before final check:
  `bun --no-env-file check-master-preserved.ts --repo <repo> --head HEAD --no-fetch --branch vorflux/part5b-c1a`.
- Disk hard stop before 90%. Build target /var/tmp/cargo-5b-c1a; disable incremental Cargo if memory/disk grows.

## Quoted-facts WIP recovery
- facts-wip.patch contains all unstaged changes from slice-4 worktree at head 045c5fef34.
- facts-quoted-page-matches.test.ts is the untracked test, supplied separately.
- `git apply --check facts-wip.patch` before application; main has integration changes, resolve narrowly.
- WIP files: rust/crates/gbrain-store/src/facts/quote.rs; napi/src/families/facts_trust.rs;
  engine-members/facts-statements.ts; engine-sql/facts-trust.ts; rust-engine/members/facts.ts;
  rust-engine/owner-ipc/routes.ts; rust-engine/store-members/facts-trust.ts; search/transcript-quote.ts.
- Need add SQL facade methods (premature methods were removed from product to keep typecheck green), access entry,
  interface/store classification, fixture reduction only when built, DOMAIN_OF, coverage family, lane/goldens.
- Reference historical b8820dcf10524cd0e27a5f38de3e4b07009617f4 only as a map; preserve CURRENT caller SQL.
- Fail-first must keep new tests but restore base source 51fe4d; then pass populated cases on all three engines.
- Do not count a Rust harness pass that stopped before reaching the target as populated parity.

## Queued after C1a: 5b-07 receipts
- EMBER-5b07-receipts-queued: do NOT start now. First reply must estimate source lines + file list;
  send DECISION if over about 1500 source lines. Guide estimate +1210, not measured.
- Rust people-promotion receipt storage, read path first; doctor healthy/empty receipts bytes match PGLite.
- Include doctor delta moved from part 9.4 (+5/-49 across 11 files, estimate).
- Targets: doctor/checks/people-promotions.ts; engine-sql/people-promotions.ts;
  rust-engine/store-members/people-promotions.ts; engine-members/doctor.ts; both SQL engines;
  rust-engine/member-access.ts; members/doctor.ts; owner-ipc/typed-member-classes.ts (absent at current base);
  store-members/index.ts; statement-deadline.ts; likely native persistence/napi families, people/promote.ts and purge paths.
- Bar: empty + populated fail-first three-engine parity; lease, rollback, purge, source deletion proof;
  never healthy if receipts unreadable. Lifecycle files owned by 5.1a/5.1e require DECISION before edits.
- No PR until part 5 lands. Receipt sub-slice lands before 9.4 or same landing slot.

## Line accounting
- Own vs base, excluding test/fixtures: +2841/-1459 before handoff-only files.
- Inherited base vs origin/master 60cf0822: +16732/-1606 (tree comparison, includes master divergence).
- Command: git diff --numstat <base> <head> -- . ':!test' ':!**/fixtures/**' | awk '{a+=$1;d+=$2}END{print a,d}'
- Own base=51fe4d, head=523c14d3b3; inherited base=origin/master, head=51fe4d.
- These include generated source/docs, not a hand-selected source-only estimate.
