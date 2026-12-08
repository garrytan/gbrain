# A1 final batch — BLOCKED, 2026-12-08 08:22 PST

Main work branch: vorflux/managed-a1-master, d1bda93ee757167bd4778817ed73343e6b506b65.
Reviewed tree e0de565c080d9854b72cd42924a83941201500f2.
Base true-merged fec2779d5a038accfac2321c88f085226eebda47.
No PR, receipt, version/format/migration bump, merge to master, force-push, or external chat.
Approved batch rules and original 14-MUST table: .handoff/managed-a1.md.
All 14 repairs implemented and pushed. Tests pushed first in 55d2feeec1.
Fixes: 01ae42fb34 (restore split and writer-first FORMAT fixes together), f91c426a40 (carry values/sequence/cache), 097e9248f7 (owner evidence/exact epochs).
New final-review MUSTs stop further fixes per EMBER-managed-A1-batch-split.

## New final-review findings: source-confirmed, NOT runtime reproduced
1. Specialist CRITICAL: housekeeping.rs:65 / carry/rows.rs:370. SQL JSON-null outcome, authority and error_detail lose four bytes in receipt capacity forecasts. Example expected reclaim 3066 versus native 3070. Preserve distinction or atomically refuse such values.
2. Specialist CRITICAL: worktrees.rs:813 / carry/rows.rs:503. JSON-null manifest becomes None and hides a draining prepared transfer that SQL's IS NOT NULL sees. Preserve presence or refuse.
3. GPT High/Blocks yes: seed/follow.rs:612. Delayed seed/follow calls check seed ID but not durable carry seal, so may overwrite/delete authoritative rows after swap acceptance. Also inspect seed.rs claim, which lacks a seal check.
4. GPT High/Blocks yes: skill-brain-bridge.ts:467. Provisioning calls executeRaw before owner registration. This limitation was already explicitly retained in the handoff (unsupported Rust TS activation). Kept at reported severity; parent decides duplicate/limit, not silently downgraded.

## Review evidence and honesty
Exactly two readers actually ran: specialist native Claude and genuine codex-cli gpt-6.2-sol.
Rendered gstack plan wanted five. Parent authorized only two. No third reader dispatched.
Collector preserved all four findings. judge: added=0 promoted=0 folded=0, no drops/downgrades.
verify is DIRTY: rendered-but-unsent adversarial/targeted briefs plus open critical findings; not a clean review or receipt.
Current review start token 37019586-5a30-4ef2-b7c8-15e37ccc3d8c; no finish invented.
Outside setup succeeded; installation gstack 1.109.1.0 for=ship checked this session.
Exact outputs and loss-free ledger are in this directory. Full live events remain /var/tmp/m3/final-review/outside-events.txt.
No additional document-release audit ran.

## Tests
Fail-first tests compiled and ran red. Both deadlock repros failed independently with five-second timeout panic.
Initial focused repairs: 76 pass / 1 fail (JSON test wrongly expected PostgreSQL-normalized 1e2/-0 to refuse).
Corrected that test to refuse 1.0/1.00/-0.0 and accept 1e2/-0; batch tests 9/9 pass.
Owner native integration 9/9 pass. TS adapter/remote/confirming/SQL topology reference 19/19 pass.
Store full run: 3483 pass / 3 fail / 24 ignored across 268 groups.
Three failures were outdated restore expectations and raw-writer-count pin; corrected, focused rerun 25/25 pass.
No repeated whole-store run after those small fixture updates. No full final workspace run.
Typecheck passed before latest master merge. Not rerun after merge.
Addon rebuilt successfully at rust/target/addon/gbrain_engine.linux-x64-glibc.node.
Four final parity lanes and 118 guards NOT RUN because new MUSTs stop the final gate.
No SHIP_RECEIPT. No READY PR-cut. A2 stays waiting.

## Size and environment
Batch product additions 228 / deletions 167, excludes tests and test-pin edit in access_flag.rs.
Conservative handoff measure: ~613 +228 = ~841, under 850 by ~9. No more product edits authorized.
Gross measure: 770+228=998 additions / 294+167=461 deletions (different measure, explicitly not binding).
Original PR-growth baseline 498; calculate final delta before READY. Master changes must not count as A1 repairs.
Source /var/tmp/m3/env.sh. Work /var/tmp/m3/a1m clean on main work branch.
CARGO_PROFILE_TEST_DEBUG=0, TMPDIR=/var/tmp. Disk 33%; keep under85%.
No extra machines started. No database started. No services left to clean up.
