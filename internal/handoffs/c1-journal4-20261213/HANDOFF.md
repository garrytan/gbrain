# HANDOFF: EMBER-journal-4 to its successor (Rust journal write lane)

TL;DR: branch `vorflux/c1-journal` is at `5ca17861128b8a18f8a796ff60a61325944c89fb` (pushed, no force, parent
`8cc3a7530131362cd35a52e13cc91e5cf98338d4`). LINKS-A part A1 is in that commit. The rest of LINKS-A and the census
sites are open. This directory sits on the earlier handoff branch `vorflux/c1-journal-handoff-20261213`; it holds evidence only and
no code. Read the code at the head commit above.

## State of the order

1. carry sync: done, accepted (b656c19ba5).
2. TIMELINE-1: done, accepted (717c4bf496).
3. ORDER-MODEL: done, accepted (8cc3a75301).
4. LINKS-A: A1 done in 5ca1786112 (CHECKPOINT 4a). Open items below.
5. Census sites: not started. forget-prepare.ts:111 and journal.ts:1224 come first.

## A1 (5ca1786112): what landed

- Typed reads `listEffectRecoveries(hostId, after, limit)` and `listGatedMirrorRequests(hostId, gateCode, allowedCodes)`
  in `src/core/engine-sql/persistence-effect-scans.ts`. The SQL text was moved verbatim from the callers
  (`evidence/a1/sql-identity.txt`: each constant occurs once, byte for byte, in the 8cc3a75301 caller; params identical).
- Rust store: `list_effect_recoveries` is a real scan now (effect_scans.rs), not a constant `[]`.
- `selectEffectRecoveries` and `resumeGatedMirrors` call the typed reads. No raw SQL left in either file
  (raw-SQL baseline rows pruned 1->0 each).
- EFFECT-SWALLOW-1: `resumeGatedMirrors` rethrows `engine_capability_missing` (scan or requeue) and clears its TTL.
  Choice: other store errors are still swallowed and leave the effects parked, as before. Silent-read baseline rows
  for resumeGatedMirrors pruned (capability_refusal_swallowed 1->0, catch_empty 1->0).
- Tests: `test/engine-parity/c1-effect-scans.test.ts` (3 arms, tally pin compared 2 / refused 0), a Rust case that
  pins the exact `retryParkedEffects` raw_sql refusal on two calls inside the TTL, `test/effect-recoveries-gap.test.ts`.
- Ruling 1 line added to the header of `test/effect-order-model.test.ts`.
- coverage.tsv: covered 1537/1718; effect_settle_direct 10/10.

## Open LINKS-A items (in the brief's order)

1. Four remote-link Rust adapters: `setEffectTransactionLimits`, `readOwnedLinks`, `deleteOwnedLinks`,
   `readLinkTargetPages`.
2. EFFECT-SWALLOW-2 at `src/core/persistence/effects.ts:965` (and receipt-true-up.ts:32-65), with
   `rethrowCapabilityRefusal` / `rethrowEngineRefusal` (engine-capability-refusal.ts).
3. Move the `effects.ts:954` gate (`requireLegacyPart5Sql(engine, 'hasRearmableTargets')`). In the SAME commit, replace
   the Rust pin in `test/effect-order-model.test.ts` with the served path (parent ruling 2).
4. Pass capacities (parent ruling 3, REQUIRED): one end-to-end `runEffectPass` case on 3 arms covering the clamp 1..20
   (effects.ts:1004), recoveries sharing the pass budget, GIT_GROUP_SIZE, SKIPPED_TARGET_LIMIT 100 (effects.ts:152,
   recordSkippedTarget about :165), and the writer-pool and recovery-byte reservations. At least 2 mutants (no clamp,
   no skipped-target cap), each failing with the oracle unchanged. Name any capacity that needs the 053/056/058 work.
5. 3-arm links-outcome byte parity.
6. `retryParkedEffects` (effect-retry.ts:137) still sends raw `executeRaw` on Rust, so a gated-mirror resume refuses
   there (pinned by the Rust case in c1-effect-scans). Unserved; name it until moved.
7. C1 ruling 083: do NOT change `chronicle/ledger.ts:197`. Record it as C1's stop if reached.

## Where things live

- Mutant script: `mutants/mutants2.py` (M1-M16; M13-M16 target c1-effect-scans). The pre-A1 copy is
  `mutants/mutants2.v1.py`. Results: `mutants/mutants3-pglite.out`, `mutants/mutants3-postgres.out` (A1 head, all 16
  killed on both modes, oracle and test hashes unchanged, source restored), older runs in `mutants/mutants2-*.out`, per
  mutant output in `mutants/mutant-M*-{pglite,postgres}.txt`. Run: `MUT_BACKENDS=pglite|postgres python3 mutants2.py
  [M1 ...]` with `ROOT` pointing at a worktree; `MUT_ADDON` overrides the addon.
- A1 evidence: `evidence/a1/` (gate, verify, guards, targeted, SQL identity, cargo, clippy, push receipt).
- TIMELINE-1 and earlier evidence: `evidence/timeline1/`.
- Runners: `runners/run-gate.py` (`ADDON=<addon> python3 run-gate.py <outdir> 4 <extra files>`; base list
  `runners/gate-files.json`, 150 files + 5 built-in extras), `runners/a1-targeted.sh`.
- On the old machine (not durable): addon `/var/tmp/addons/linksa-a1.node` (sha256 11542af2...1784), built from
  5ca1786112 with `bun run rust:build`. Rebuild on a new machine; Rust changed in A1.

## Gate extras for the next checkpoint

`test/engine-parity/c1-canonical-timeline-insert.test.ts test/effect-order-model.test.ts
test/engine-parity/c1-effect-scans.test.ts test/effect-recoveries-gap.test.ts` (159 files at A1).
