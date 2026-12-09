# Receipt placement at a95d78101c

Ember approved EMBER-5b07-doctor-placement; this is not a Garry ruling.
Product checkpoint pushed with plain commits/push. No PR, CI dispatch or comments.

- Added exactly one placement module: src/core/rust-engine/register-people-promotion-receipts.ts (13 lines, type-only interface augmentation).
- Shared src/core/rust-engine/members.ts receives one contiguous seven-line registration block between PERSISTENCE_MEMBERS and ACCESS_MEMBERS.
- Restored engine-members/doctor.ts to exact accepted blob 9f53f4c24b25df9abce8a8b7a5e729f9eb41503e.
- Restored rust-engine/members/doctor.ts to exact accepted blob 9e7382d2e495b406b729cdcfe887c0f51feddbb4.
- First attempted central placement after DOCTOR_MEMBERS conflicted with incoming RECORDS_MEMBERS; a second plain commit moved it outside that hunk. No inherited hunk resolved.
- All 52 own-registration file/branch checks below pass. keys.rs and keyspaces.rs clean in every trial.
- Receipt-specific source delta vs accepted checkpoint: +553/-36 (conservative: includes inline Rust tests). Excludes unrelated inherited part5 files init-first-run.ts, agent-markers.ts, agent-output.ts and generated structural manifest.
- Broader source proxy vs accepted checkpoint including those inherited part5 edits: +611/-63.
- New receipt key family, prefix 0x34 (ASCII 4); existing layouts unchanged. Shared storage overlaps: keys.rs and keyspaces.rs.
- Final native addon build PASS, release build 6m15s. Native receipt tests previously 4 pass.
- No-undo PASS (0/31) after push vs current origin/master 9cb513fe6106f29922f46e2d37877b1a3e7d3b31.
- Placement typecheck PASS before final block movement; final verify pending.
- Final census attempt failed: kernel OOM signal9 during the single Bun process, while native addon build also ran. Recover serially with separate census shards; do not count the incomplete run as a pass.
- Targeted 3-engine receipt parity PASS: two populated cases served on PGLite/Postgres and Rust two equal, zero refusals. Fence doctor parity PASS: five cases on all three engines.
- PGLite JSON and human-text snapshots PASS; Postgres JSON snapshot PASS; doctor registry order snapshots PASS.
- Disposable initialized Rust base-vs-checkpoint JSON comparison PASS: same 26 check names/order and normalized JSON. No dedicated existing Rust doctor JSON/human-text snapshot exists. Rust human-text and Postgres human-text base comparisons pending.
- Rust CLI parity 46 pass (doctor excluded from that existing suite); refusal test PASS.
- READY remains withheld until human-text equivalence, final census and verify results exist.

## Owner follow-up
fold the people-promotion receipt members back into the doctor member map and interface when that part lands; remove src/core/rust-engine/register-people-promotion-receipts.ts

## Trial evidence

# Final additive receipt placement trial

Product placement: 731afb191c. Inherited conflict hunks remain unresolved.

## part5-pr

- `rust/crates/gbrain-store/src/keys.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/keyspaces.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/lib.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-napi/src/families/mod.rs`: own block outside conflict hunks (file clean).
- `rust/scripts/store-boundaries/domains.tsv`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/members.ts`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/register-people-promotion-receipts.ts`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/member-access.ts`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/store-members/index.ts`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/owner-ipc/confirming-reads.ts`: own block outside conflict hunks (file clean).
- `src/core/pglite-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/postgres-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/statement-deadline.ts`: own block outside conflict hunks (file clean).
## part7-3-purge

- `rust/crates/gbrain-store/src/keys.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/keyspaces.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/lib.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-napi/src/families/mod.rs`: own block outside conflict hunks (file clean).
- `rust/scripts/store-boundaries/domains.tsv`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/members.ts`: own block outside conflict hunks.
- `src/core/rust-engine/register-people-promotion-receipts.ts`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/member-access.ts`: own block outside conflict hunks.
- `src/core/rust-engine/store-members/index.ts`: own block outside conflict hunks.
- `src/core/rust-engine/owner-ipc/confirming-reads.ts`: own block outside conflict hunks (file clean).
- `src/core/pglite-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/postgres-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/statement-deadline.ts`: own block outside conflict hunks (file clean).
## part7-5-repair

- `rust/crates/gbrain-store/src/keys.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/keyspaces.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/lib.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-napi/src/families/mod.rs`: own block outside conflict hunks (file clean).
- `rust/scripts/store-boundaries/domains.tsv`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/members.ts`: own block outside conflict hunks.
- `src/core/rust-engine/register-people-promotion-receipts.ts`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/member-access.ts`: own block outside conflict hunks.
- `src/core/rust-engine/store-members/index.ts`: own block outside conflict hunks.
- `src/core/rust-engine/owner-ipc/confirming-reads.ts`: own block outside conflict hunks (file clean).
- `src/core/pglite-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/postgres-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/statement-deadline.ts`: own block outside conflict hunks (file clean).
## parts89-successor-94

- `rust/crates/gbrain-store/src/keys.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/keyspaces.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-store/src/lib.rs`: own block outside conflict hunks (file clean).
- `rust/crates/gbrain-napi/src/families/mod.rs`: own block outside conflict hunks (file clean).
- `rust/scripts/store-boundaries/domains.tsv`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/members.ts`: own block outside conflict hunks.
- `src/core/rust-engine/register-people-promotion-receipts.ts`: own block outside conflict hunks (file clean).
- `src/core/rust-engine/member-access.ts`: own block outside conflict hunks.
- `src/core/rust-engine/store-members/index.ts`: own block outside conflict hunks.
- `src/core/rust-engine/owner-ipc/confirming-reads.ts`: own block outside conflict hunks.
- `src/core/pglite-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/postgres-engine/facade-members.ts`: own block outside conflict hunks (file clean).
- `src/core/statement-deadline.ts`: own block outside conflict hunks (file clean).

## Final integrated checkpoint and DECISION

Product a75ffbe0e4 integrates moved part5 2757db49f99e7bc319d099c4373258f296ef3db4 via plain no-ff cff02d49ba. Current master is d7405cb98a18f6131f6eeb00bc94b30752b79ec6; no-undo PASS (0/32).
Typecheck PASS; integrated verify 111 pass, 0 fail, 1 self-skip (moved-skills no destination), 58 seconds.
The integration touched only upstream link visibility, list counts, deferral refusal and corresponding tests plus regenerated accounting. Receipt/doctor files did not change.
Doctor targeted verification PASS (11/11 commands), including initialized Rust JSON and Rust/Postgres human-text base-vs-placement comparisons. Output normalizers removed only disposable paths/database names and timings. No user-visible order or output change. Dedicated Rust doctor snapshots do not exist; used direct base comparison instead.

Final census remains BLOCKED. Existing test/engine-parity/coverage.ts interfaceMethods() scans only top-level interface declarations in engine.ts and engine-members/*.ts; it does not traverse module augmentation in register-people-promotion-receipts.ts. coverage.ts --write fails: not in BrainEngine: readPeoplePromotionReceipt, listPendingPeoplePromotions, insertPeoplePromotionReceipt, patchPeoplePromotionReceipt, acquirePeoplePromotionLease, releasePeoplePromotionLease. TypeScript typecheck passes; this is an AST census limitation, not a runtime/refusal failure.

DECISION recommendation: allow the smallest augmentation-aware edit to the existing coverage reader (and any other existing interface census reader that shows the same omission), plus regenerated accounting only. Keep both doctor files exact, add no new file, retain one contiguous shared registration block. No implementation of this extra reader edit before approval.

Honest intermediate failures: first monolithic census OOM signal9; recovery shard0 was rejected (shards are one-based); corrected shard1 stopped before dependency integration. Initial generated merge-conflict regeneration failed because of this census limitation; a shell chain nevertheless committed markers locally. Follow-up a75ffbe0e4 removed all markers before push; verify green. No markers remain in current checkpoint.
