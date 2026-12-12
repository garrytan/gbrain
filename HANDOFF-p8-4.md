# Part 8 handoff 4 (ruling H, brief EMBER-p8-successor-7)

Written 2026-12-12 (PST) by part 8 owner session a13e72fc-cbba-43af-83a7-d62d35996b74 after its 4th compaction.

TL;DR: `vorflux/part8` = `vorflux/part8-links` = `e046d2830d` is the accepted checkpoint (ruling EMBER-p8-ckpt7-1).
Its evidence branch is `vorflux/part8-evidence-7` = `7b739c69bd`. Item 8 (rank/identity typed reads) is built and
green on the worker branch `vorflux/part8-item8` = `8fefb79af0`, but it is not checkpointed yet. G5-40 (harness false
pass) is fixed on `vorflux/part8-g540` = `466c1aed65`; its full Rust-arm sweep was still running when I wrote this.
We learned that the repair33 test failure is a part 7b defect (commits 1d02b0138f and 9687689838), not part 8's.
You should checkpoint item 8, then finish G5-40 from its sweep, then report repair33 to Ember, then continue the queue.

Earlier notes still hold: HANDOFF-p8-3.md (`vorflux/part8-handoff-3` = 3155b5a6d0), HANDOFF-p8-2.md
(`vorflux/part8-handoff-2` = a985ede5a8; rulings in `handoff-p8-2/rulings/`) and HANDOFF-p8-1.md
(`vorflux/part8-handoff-1` = bf0fdcfa63).

## 1. Branch heads (origin, verified 2026-12-12)

| Branch | Head | State |
|---|---|---|
| vorflux/part8 | e046d2830d | Accepted checkpoint 7 (EMBER-p8-ckpt7-1). FF of 76ff565473: a4b21b4222 (red), db71e0ae29, c81b909667, b4fb8d94f2, e046d2830d. |
| vorflux/part8-links | e046d2830d | Same as part8. Fast-forward this line. |
| vorflux/part8-evidence-7 | 7b739c69bd | e046d2830d + `handoff-p8-evidence-7/` (README + 28 logs). Never merge. Name this SHA in the next CHECKPOINT. |
| vorflux/part8-item8 | 8fefb79af0 | e046d2830d + item 8 (2 commits). Not reviewed by Ember. FF candidate. |
| vorflux/part8-g540 | 466c1aed65 | e046d2830d + G5-40 harness fix + new test. Sweep not finished. |
| vorflux/part8-handoff-4 | this note | e046d2830d + this note only. Never merge. |

Never merge: vorflux/part8-handoff-*, vorflux/part8-backup-914f9cfd1b (donor), vorflux/p9-init-red, any fu-5.3 branch
(vorflux/fu-5.3-rust = 2a03914192 is a donor), vorflux/part7b 982bea5062 / 705cc32b08 / 7db6af031d.
origin/master = 1cbb948a85 (batched master merge comes later, once).

## 2. Ruling EMBER-p8-ckpt7-1 queue (in order) and state

1. Item 8 (EMBER-p8-mf6-1 = A): DONE on `vorflux/part8-item8`, needs checkpoint. See section 3.
2. `test/part7-repair33-caller-bytes.test.ts`: investigated, NOT reported. See section 5.
3. MF-RECUT-P8: 21 store-members adapters from donor 914f9cfd1b, test-first per member, `cherry-pick -x` where code matches. Not started.
4. G5-40: fix committed, sweep running. See section 4.
5. w82m (ac76ed1dc3). Not started.
6. w85 Part C (8318f20ff5). Not started.
7. w85b body-readers (8069d49a3f). Rows may only shrink; if they cannot, send one DECISION. Not started.

Push a CHECKPOINT after each green piece.

## 3. Item 8: typed exact-identity, entity ranking and rank coverage reads

Commits on `vorflux/part8-item8`:
- `e61dc4f6d3` hand-port of `listExactIdentityCandidates`, `rankEntities`, `readRankCoverage` (donor 2a03914192:
  d53e563951, 29fca045a5). Callers moved off executeRaw: `src/core/ops/whois.ts`, `src/core/ops/graph-rank.ts` (2 sites),
  `src/core/identity/owner.ts` (~143 only). No Rust change: Rust and napi already serve the members.
- `8fefb79af0` = `cherry-pick -x 313c718d2d` (isolate ranking reads from the plugin bundle). Conflicts in
  `cli-reads-ops.ts`, `pglite-engine.ts`, `postgres-engine.ts`: kept HEAD, removed the three wrappers +
  `RankCoverageRow` from cli-reads-ops.ts, added the re-export, repointed both `facade-members.ts` delegates at
  `cliReadsRankingImpl`. Engines end unchanged.
- `541ecd0a38` (plugin regenerate) was empty after regenerate, so it was skipped. Say so in the CHECKPOINT.

Evidence (`handoff-p8-4/logs/item8-*`):
- red 0/12 (member missing on PGLite arm), revert-red 0/13, green 13/0 with Rust 11 equal / 0 refused / 0 diverged.
- final run after the cherry-pick: 11 files, 192 pass / 0 fail; tallies rank-identity-members 11/0/0, cli-reads-ops 3/0/0,
  hidden-exact-identity 6 equal / 4 refused.
- gates rc=0 (`item8-gates.txt`): typecheck, raw-sql ratchet (only shrank: owner.ts 4->3, graph-rank.ts and whois.ts
  rows removed), module-size, function-size, engine-sql ratchet, page-body-readers, engine-sql-dynamic; regen:all clean.
- goldens: only the three new names, three RLS entries "none", part5 cli_reads_ops census 6 -> 9.
- B1 (src+rust): +127/-24 over both commits (tests +416/-13). Report it on its own line.

Caveats to state honestly:
- `regen:all` fails on `e61dc4f6d3` alone (plugin "Browser build cannot import Bun builtin"); passes from `8fefb79af0`.
- `test/engine-parity/part5-lineage-closed-direct.test.ts` fails on the `[postgres]` arm in `beforeAll` with
  `shadow_seed_fingerprint_context` (docker Postgres locale; recorded in `/memory/testing/gbrain/known-issues.md`).
  Not yet proven on base e046d2830d. Run it on e046d2830d before the CHECKPOINT to prove it is pre-existing.
- owner.ts raw SQL at ~85, ~119, ~132 stays raw. `listGoogleSourceMembers` / `listOwnerMemberLinks` do not exist on HEAD.
- Rust refuses `includeMarked: true` by name (`engine_capability_missing`); unit-tested.

Next: in `/code/garrytan/gbrain-p8` fast-forward `vorflux/part8-links` to 8fefb79af0, run
`bash handoff-p8-4/scripts/ckpt.sh <wt> ckpt-8fefb79af0 <addon-links1> <db> <testlist>` (add the item 8 test files
to `testlist-ckpt7.txt`), tsc, push FF to part8-links and part8, push an evidence branch, send CHECKPOINT.

## 4. G5-40 (ASTRA63 P8-G5-40): harness false pass

Defect: `checkRustArm` (test/engine-parity/harness.ts) built the accepted refusal capabilities from called + declared
members, so a terminal refusal naming a declared-but-never-called member's capability counted as refused.
Fix (466c1aed65, +24/-2 test-only): `capabilitiesOf(members)` helper; reached-member `capabilities` still drive
`refusedBy` and `caught` (not loosened); new `calledCapabilities` / `refusedByCalled` from `c.calls` only; when
refusedBy && !refusedByCalled it throws `[rust] "<case>" ends on a typed refusal that names only the capability of
declared members it never called (<members>)`.
Test: test/rust-arm-harness.test.ts "FALSE PASS 3 ...": red 12/1 (`G540-red.log`), green 13/0 (`G540-green.log`).

Open: background sweep of all 343 parity files with the fix (`/var/tmp/p8/logs/G540-sweep/`, summary.tsv). When done:
`grep -l "never called" /var/tmp/p8/logs/G540-sweep/*.log` lists the flips. Compare other failures against a baseline
sweep at e046d2830d. Each flip is either a real refusal on a called member (fix the case's `calls`) or a hidden gap.
READY must explain each tally pin that moves. Then revert-red (restore the old capability set; new test must fail).
If the machine is gone, rerun with `handoff-p8-4/scripts/run-sweep.sh <wt> <addon> <pgurl> <filelist> <outdir>`.

## 5. repair33 (queue item 2): part 7b defect, not part 8

At e046d2830d `test/part7-repair33-caller-bytes.test.ts` = 11 pass / 2 fail (`r33-e046.log`):
- "facts-rehome repair rechecks the candidate then invokes its typed move": `tx.listRekeyLosers is not a function`.
- "purge replay caller preserves the recorded request and hash in its typed replay write":
  `tx.readPurgeReplaySchema is not a function`.
Cause: the test's stub engines lack typed members added by part 7b commits 1d02b0138f (dropRekeyDuplicates via typed
rekey members) and 9687689838 (purge and takes/version repair reads via typed members). Both are ancestors of 7b
9f7deeca95 (inherited by part 8), not on master. Same 11/2 on 7b 9f7deeca95 (`r33-7b-9f7deeca95.log`) and current
origin/vorflux/part7b 43b1d4e9d7 (`r33-7b-43b1d4e9d7.log`). Test file unchanged since 9f7deeca95.
To send Ember: cause is part 7b's; offer to fix like the unit pins (add typed members to the stubs, move pins to them,
show mutation-red) if Ember assigns it to part 8.

## 6. Still owed for READY

- HANDOFF-p8-2 section 5 and HANDOFF-p8-3 items.
- A1 revert-red proofs (RAW-revert-red.log, TPDL logs, init revert-reds; in handoff-p8-3/logs and evidence-7).
- B1 report (own / carried / inherited on separate lines), ASTRA63-P8-VERIFY.md SHAs, export goldens, Text order notes (COLLATE "C").
- Must-fix 2: 8.5 privacy (w85). Astra G2-4, P8-G4-5/G4-6.
- Confirm embedding-plane doctor hint fix (fxe 35d345eeaa / d4cb30c830).
- One batched master merge (origin/master 1cbb948a85), then full verify.

B1 so far (src+rust, tests excluded): own prior +38/-15; own item 7 + c1-unit4 (76ff565473..e046d2830d) +409/-177;
own item 8 (unaccepted) +127/-24; carried imp +177/-45, flagreg +66/-18; inherited 7b +6100/-828.

## 7. Machine notes

- Scripts: `handoff-p8-4/scripts/` (ckpt.sh, gates.sh, postmerge.sh, pt.sh, run-sweep.sh, mut-run.py). pt.sh needs `./test/...` paths.
- Postgres: docker `p8-pg` port 5441, DBs gbrain_test_p8, _1, _2, _3. Addon for current Rust: built from db71e0ae29.
- Rust build: `flock <lock> env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build`.
- tsc: `NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck` before every push. `regen:all` may exit 137; rerun.
- New parity file: byte-sorted row in test/postgres-unit-arms.txt, `bun test/engine-parity/coverage.ts --write`, `bun run regen:all`.
