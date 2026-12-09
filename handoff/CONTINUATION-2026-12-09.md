# Historical continuation only

Superseded by FINAL-C1A.md. Paths, symlink setup, test totals, receipt status, and integration instructions below describe an earlier checkpoint, not the current state.

# C1a continuation checkpoint

## Pushed product
- Product: `vorflux/part5b-c1a` at `94dcc3ef4b`.
- Current master `60cf0822f59f417d244544daca97fbeabc3ea5ce` merged once with plain `--no-ff` at `e5b3b56ff1`.
- Moved part 5 branch `4f5794ebef53414189e9d151077474725521af89` merged once with plain `--no-ff` at `6490d527bc`.
- Conflict resolution: preserve incoming `readAccessTokenMemberGrant(... opts?.lock !== false)` and C1a `bumpPageRetrievals` delegate.
- No PR, GitHub comment, CI dispatch, auto-merge or other-person message.
- Existing owner build ruling covers continuation. No new plan approval requested.

## Completed work
- `e103f6c685`: repaired five original verify failures. Coverage SQL uses bound `sqlFragment` composition. Approved fixed spelling constants and member-access predicate are documented in the guard; rejection tests still pass. Removed stale orphan/silent-catch rows. Restored only the original master raw recovery-scan allowance. Removed one blank engine interface line, without raising its ceiling.
- `6490d527bc`: moved part 5 integration.
- Direct populated probeTargetRows and resolveFrozenHits assertions fix census's zero-reference classification without weakening the census.
- `94dcc3ef4b`: completed recovered quoted-facts member across SQL/PGLite/Postgres/Rust/N-API, access and IPC maps, fixtures, lane and coverage, callers and goldens.
- WIP `git apply --check` passed before applying the patch.
- Current caller's three SQL provenance arms and changed/page-version tests were moved, not replaced by an older historical query. The typed member adds DISTINCT and deterministic fact/page order.
- Two populated parity cases cover markdown provenance, derivation, both session prefixes, soft-deleted pages, duplicate routes, duplicate/missing IDs, empty type/ID inputs, version-only changes and source-qualified slugs.
- Five accepted `c1a-gaps.tsv` rows unchanged. No new gap or silent result.
- Queue ceiling remains 2259, `admitJob` remains present, and ac7c352027 is an ancestor. Only this ceiling differs from the pinned C1a base; no ceiling raises.
- Mention fixture asserts original Postgres locale output and exact PGLite/Rust byte output; named reorder inventory unchanged. Three-engine run passed.

## Verified in this session
- Standalone final typecheck: PASS.
- Final `bun run verify`: 111 pass, 0 fail, 1 self-skip (moved-skills has no destination), 59 seconds.
- No-undo latest handoff runner is identical to current master's runner: PASS (0/30), before product push.
- Addon rebuilt twice from this machine's source; final build includes quoted-facts route.
- Native `cargo test -p gbrain-store --lib effect_recoveries_refuse_unmodeled_worktree_storage_and_bad_casts`: 1 passed, 0 failed, 1672 filtered.
- Quoted-facts fail-first with base source `51fe4d369b` and retained expanded tests: 0 pass, 2 fail, both missing target method.
- Quoted-facts all three engines: 2 served on PGLite, 2 served on Postgres, Rust 2 equal, 0 stopped on refusal, 0 expected divergence.
- Refusal/order/readiness/facade/shadow-settings integration: 132 pass, 2 intentional backend-specific skips, 0 fail across 7 files.
- Direct delivery plus engine-surface census test: 14 pass, 0 fail, Rust 2 equal, 0 refusal.
- Guard boundaries: dynamic SQL guard rejection/acceptance tests passed; an early refusal batch hit stale addon before rebuild and was rerun successfully after rebuild.
- `regen:all --goldens`: final serial run PASS. Goldens add target member and update mechanical counts. Type goldens also reorder equivalent `recencyBoost` union members (0|1|2 -> 0|2|1), no semantic change.
- Final census: 2743 pass, 0 fail, 53 skip, 47 todo; 2843 tests/197 files; exit 0 (510.79 seconds).

## Honest intermediate losses
- First census: 2737 pass, 6 fail, 53 skip, 47 todo. Five failures used the stale prebuilt addon; one found missing direct delivery references, now fixed.
- A concurrent census/verify/regen/Cargo attempt exhausted resources: census signal 9; typecheck/search-path/export-golden timed out. Infrastructure issue 8726 recorded. Heavy checks now run serially; final verify and regen passed.
- No production/configured GBrain CLI invoked. Only isolated test databases and stores.

## Local setup (not portable evidence)
- Bun dependencies installed.
- Postgres 17 plus pgvector: `/var/tmp/c1a-pg`, 127.0.0.1:55432, `gbrain_test`, `en_US.UTF-8`, trust local test auth.
- Start/stop: `/usr/lib/postgresql/17/bin/pg_ctl -D /var/tmp/c1a-pg ...`; stop before session rotation.
- `rust/target` is an ignored symlink to `/var/tmp/cargo-5b-c1a`, because rust/scripts/build.ts forces --target-dir. Environment CARGO_TARGET_DIR alone does not redirect that script. Final addon under target/addon.
- Base fail-first worktree `/var/tmp/c1a-fail-first`; handoff worktree `/var/tmp/c1a-handoff-work`. Remove after pushing handoff.
- Raw logs in `/var/tmp/c1a-*` are working material, not portable evidence.

## Next: receipt scope decision, no lifecycle edits yet
- 5b-07 estimated 1200-1450 added/changed source lines (guide estimate, not measured implementation).
- Read-only inspection found no existing `engine-sql/people-promotions.ts` or Rust receipt module.
- Planned files: `src/commands/doctor/checks/people-promotions.ts`; new `src/core/engine-sql/people-promotions.ts`; new `src/core/rust-engine/store-members/people-promotions.ts`; `src/core/engine-members/doctor.ts`; both SQL facade-members files; Rust member-access, members/doctor, store-members/index, owner-IPC routes/confirming reads; `src/core/statement-deadline.ts`; new native receipt persistence module and N-API family registrations; `src/core/people/promote.ts`; purge/source deletion lifecycle paths only after a DECISION.
- Lifecycle files owned by 5.1a/5.1e must not be edited without the lane owner's decision. Need that decision for purge/source-deletion integration before claiming full receipt storage safe.
- No receipt implementation started. Doctor currently rethrows typed raw-SQL capability refusal; do not turn that into healthy/empty.
- No new gap permitted without a decision.

## Line accounting at 94dcc3ef4b
- Broad own vs 51fe4d369b, excluding test/fixtures: +3307/-1580 (includes incoming master/part5 and generated/docs).
- Broad inherited base vs current master: +16732/-1606.
- Source-only proxy (src/rust/scripts, excludes fixtures/tests/test_support/*test*/*generated*/embedded-schema): own +2906/-1264; inherited +15911/-1135.
- Combined source-only proxy vs master: +18483/-2065; not the own-lane cap. Final cap must be measured after dependency parts land.
