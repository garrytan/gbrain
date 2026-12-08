# Multi-user trunk handoff

## Scope and holds

- Trunk branch: rust-engine/multiuser. No master merge, PR, auto-merge, branch deletion, workflow dispatch, workflow rerun, or workflow cancellation.
- Master and macOS holds remain. No new multi-user features before C1 fresh init works.
- The L4 lane must not merge the trunk until its READY with atomicity tests. Do not intake the L4 lane before its READY and explicit approval.
- rhk fix A + T1 + T2 due December 7 at noon PST. B1 cut DECISION due December 7 at 4 PM PST.
- No autoplan ran under the inherited scope ruling. No ship receipt is required for this trunk push.

## Implemented behavior

With multi-user on, a repair whose page write loses to concurrent writers after its retries reports failed with the resume command, instead of skipped.

This is a named behavior difference. Other revision conflicts remain skipped. Optimistic reruns now carry the lost page key and queue for it before taking other keys. The wait uses the earlier call/transaction deadline, or a 30-second fallback when neither exists. The 30-second fallback is a judgment, not a measured optimum.

T1: migration 355 repairs the unfinished persistence-effects index through the online-index helper. Fresh PGLite schema output changes only its version stamp, 354 to 355; DDL is unchanged.

T2: single_flight, set_transaction_read_only, and rollback use the poisoning exclusive guard. Four panic tests failed first with the plain lock and passed after the guard switch.

## Evidence

- Pushed head before byte-proof follow-up: 54d4909c9f678329d68db5550383ccb801e30b9b, plain fast-forward from 0d354f91c2.
- Push CI runs, supplied by the operator: 47764391509 Rust CLI parity; 47764391645 Rust multi-user access self-check. Both were in progress when supplied. The operator owns checking them. Do not poll.
- Gate began on 814c337661. Two initial inventory failures were fixed in 54d4909c9f and their affected checks reran green. Bun gate: 136 steps. Verify: 111 pass, 0 fail, 1 skip. Lock inventory: 16 pass.
- Sweep: 375/375 files, 7139 pass, 0 fail.
- Parity: 632/632 files, 4088 pass, 0 fail; Rust arm 3937 equal, 82 stopped.
- Self-check: 316 + 316 files, zero failures, mismatches or missing fences.
- Cargo: default 4138 pass; multi-user 4062; concurrent-write 4062; simulation 4064; zero failures. Formatting and both Clippy checks pass.
- Scratch Postgres goldens: schema catalog 8 pass, 1 optional pooler skip; doctor JSON 1 pass; doctor hot checks 1 pass; zero failures.
- rhk baseline: key hold env 0/10 green; key hold config 0/10; hold env 4/20. Fixed: key hold env/config 10/10 each; hold env/config 20/20 each; switch-off env/config and single-user Rust 10/10 each.
- Byte-proof follow-up: test/repair-transaction-contention.test.ts compares the entire JSON buffer, including key order and all fields. Only the test scope identity is fixed before execution. No output normalization occurs. The fixed output matches the literal pre-fix baseline on PGLite, and single-user native Rust matches that exact PGLite output. Both new tests pass on pre-fix 7e54714500 and on the fixed worktree. The full updated file has 5 pass, 0 fail.
- The baseline worktree received only the current test and contention predicate module needed to load the test file; its repair core remains pre-fix. The forcing-test-only baseline commit changes no repair implementation.

## Sandbox tooling gap

Recall is unavailable because the configured launcher cannot resolve @gskills/core. Doctor confirms the same error. Do not fix the launcher unless a gate needs recall.

The sandbox-local brain /home/ubuntu/.gbrain/brain.pglite had a legacy lock owned by dead PID 181815. With approval, the repair tool moved /home/ubuntu/.gbrain/brain.pglite/.gbrain-lock to /home/ubuntu/.gbrain/brain.pglite.legacy-lock-removed-2026-12-07T04-51-42-927Z. No brain data was removed.

## Known reds and named losses

- Brainbench under load. cargo-deny unavailable; pin-project-lite 0.2.17 yanked. T3 is not done and blocks any multi-user PR to master.
- Inherited reds need current verification: rust-generation-managed; doc-history core-persistence-continued.md; engine-sql-dynamic facts-trust.ts. Trunk-owned reds: cli-cold-start-registries and dispatch-response-meta.
- trust-write-gate-drift recorded cleared.
- Named loss (a): the 30-second pool-weight default for 18 trunk lanes is a guess. Measure before a default-engine switch.
- Named loss (b): fixed by regeneration; rust-managed-tally.tsv now contains disabled-member-writes, 6 equal.
- migrations-above-master-v334 had a missing 349 on the pre-fix baseline; the migration-order update fixes that existing red.

## Carried losses

Named loss (MUST-4 token parity): a disabled member's legacy token is refused as an unbound token (requester_scope_required), so it no longer answers byte for byte like an ungranted member's token. OAuth clients are unchanged. Accepted on the trunk 2026-12-08.

rhk fenced residual; import hold over served; quoted-page timing note; 9:28 AM idle gap; older served brain refuses minTrust; December 4 slip from 6 PM to 10 PM; L4 READY slip from 6 AM to noon PST; "207 of 289 remote reads are refused under a trust floor".

## B1 carry list

- About 15K source lines per PR; tests and fixtures do not count. Each cut carries its parity tests in CI.
- New L4 parity cases and principal-session wrap; seven-file CI coverage; stdio identity test; new test files.
- CI git needs 2.47 for effect-git-secret-gate; host has 2.43.0.
- PR 11032 reconcile port; listTrustColumns derivation_inputs; tally regeneration now fixed.
- Fail-closed member-key losses: agent_policy, policy_snapshot, policy_check, find_orphans, onboarding_status, entity card references_unavailable. Do not start owner-scoped policy approval summaries.
- Human review: remote-config-classes.ts, rust-served-config-classes.test.ts, remote-registry-guard.ts source scoping.
- P2: read=nothing wording and full member-readable key-set test.
- Master blockers M11, M12, M13; M13 fix C belongs to g5. Must-fix A, B, B2, C2, D2, F2 remain governed by their lane rulings.
- Streamed uploads skip folder-rule recheck; fallback save skips page.published ledger row; readback ignores caller view.

## Build hygiene

Set CARGO_TARGET_DIR outside /code. After each rust:build, prune rust/target/{release,x86_64-unknown-linux-gnu,test-tmp,unit-tmp}; keep rust/target/addon. Do not print the environment.

## S5 intake and MU6 prerequisites

- S5 intake head: 14b2fcc73049a21500660878adb2fbf19eca174c. Keep trunk principal snapshots and post-call scope checks while adopting S5 queued-call cancellation and whole-read reauthorization.
- Under MU6 A1, G15, G16 and G17 served-session hardening are must-fix before MU6 opens to master.
- M11, M12 and M13 remain master-blockers. M12 carries 43 allowlisted reads without a server guard and 80 unplaced hand reads.
- Named S5 losses: wait_job, agent job forms, finished_since lists, sources_status and get_status_snapshot remain refused remotely.
- served-remote-jobs now uses the owner-bound admin. A non-owner member admin reading the whole queue is lost coverage, not a pass. The M11 fence test remains due from the S5 lane.
- Full gate on 50ebbf86ce accepted as no new merge-caused failure, not green. Carried reds: 28 unit failures in 18 files, all red on 7e54714500; rust-served-federated-claims; receipt-capacity golden 202451 versus 202491 bytes; optional pooler skip. Inherited doc-history, engine-sql-dynamic and rust-generation-managed remain named.
- cargo-deny v0.22.3 is installed. Actual baseline check fails RUSTSEC-2026-0649 and RUSTSEC-2026-0650; bans, licenses and sources pass. T3 stays due December 7 at 9 AM PST, including pin-project-lite and a clean real check.

## T3 dependency and TSV correction

- Both RUSTSEC-2026-0649 and RUSTSEC-2026-0650 name serde_json 1.0.154. Minimal fixed release: 1.0.157. The lock-only bump changes serde_json and its checksum, no other package.
- pin-project-lite is already 0.2.19 after the Rust-main merge. The earlier 0.2.17 carried note is stale. No further pin-project-lite bump is needed.
- Real cargo-deny output after the serde_json bump: `advisories ok`; full check: `advisories ok, bans ok, licenses ok, sources ok`.
- Current master 04f7bbadbb still locks serde_json 1.0.154 and pin-project-lite 0.2.19. Carry serde_json 1.0.157 as a parts/master sync item; the fix is not exclusive to multi-user code.
- Correction: rust-served-set.tsv is a review-owned membership inventory, not an output of a checked-in membership generator. The file and runner are absent on master. Its reader permits an omitted empty reason column. A canonical formatter now removes trailing whitespace without changing membership; a fail-first test enforces that format. Do not describe the old tabs as a verified master generator behavior.

## Required privacy atomicity gate

The existing Rust multi-user access self-check workflow's access-guards job now runs test/privacy-entity-atomicity.test.ts as a required step. No new lane, continue-on-error, skip condition, typed-refusal conversion or threshold change. The addon and native multi-user env arm are mandatory. Its companion workflow-contract test pins this wiring.

The proof checks per-entity atomicity, not all-five-entities atomicity: entities 1-2 may commit whole; a fault in entity 3's timeline must leave entity 3 absent, stop 4-5, and the successful retry must produce all five whole without copies. An ordinary unsupported refusal cannot pass; the retry must report written. Failed reads throw and fail the proof.

Fail-first: current trunk c4c1d9bfe0 fails with entity 3 left as page, 0 timeline, 1 links and reports written; identical fixture passes on the existing, unmerged L4 atomic fix bd7be94ff5 with PGLite and multi-user Rust. This proof worktree uses the trunk's native addon; the privacy fix is TypeScript. L4 is NOT merged or accepted by this evidence. The trunk gate is intentionally red until the authorized privacy fix intake. Do not relax it to make the lane green.
