# PAUSED: EMBER-journal-15 (merged-tree proof), paused by lead -83, 2026-12-15 ~07:42 PST

The bake-off decision paused broad Rust v1 parity and mirroring work. Everything built is preserved. Start nothing new from
this note without a new ruling from the lead.

## Heads at pause (each checked with git ls-remote)

| Branch | Head | Note |
|---|---|---|
| vorflux/c1-journal | eb618840ddde56d4007c72b8ec7c2277bd9cb007 | unchanged; nothing pushed by journal-15 |
| vorflux/c1-carry | a1bbe966f30f4f33e35ebe58a610b130bce173bd | unchanged by journal-15 |
| vorflux/part8-preserve-760e06551d | 3014436d18df65fb5ff13ff03f55e5dba23f607d | unchanged |
| vorflux/c1-journal-merged-paused-wip | 900a04a180ee3b4554b9e72d4062dff702d76fe1 | NEW: merged tree M4 8df73957ad + PAUSED-MERGED-PROOF.md |
| vorflux/c1-journal-handoff-20261213 | this commit (parent 4bf323d780) | this note |

Merged chain: M1 bf67e11f1e (tree f98d2901b5, 25 conflicts) -> M2 3e1cfcb913 (tree 3168ef656f, 41 conflicts, carry
63be3830d3) -> M3 5d67dafaca (tree 19641d85df, 2 generated conflicts, carry a1bbe966f3) -> M4 8df73957ad (tree 32ce188117).

## Proven on the merged tree

- cargo test -p gbrain-store on M4: 279 binaries, 3655 pass / 0 fail / 24 ignored (evidence/cargo-m4-results.txt).
- -82 item 1: readPageTrustRows serves on Rust. S2 budget probe equal on pglite/postgres/rust at every budget
  (300 -> 284 used / 2 dropped). Carry's 247/11 fixture is not available here (evidence/m3/s2-m3.txt).
- -82 item 2: Rust remember served end to end; raw-SQL ratchet 4794 (M2 run). CLI remember, forget, re-remember
  refused fact_withdrawn, same as PGLite.
- -82 item 3: hot-memory facts identical on all three engines; diff files empty (evidence/m3/diff-*.txt).
- Ask (a), dynamic B probe: every forget entry runs with excludePrivate true; remote-forget-tier guard false everywhere.
  Instrumentation was never committed (evidence/m3/c1conf-*).
- Owed checks: withdrawal.ts:222 no longer stops CLI remember on Rust. 10j (:788 clearChangedTakeResolutions): a Rust
  edit of an existing page stops first at trust/page-write.ts:315 recordAgentPageLowering (page-prepare.ts:1397), a
  post-bake-off item; take-resolution-writes-direct.test.ts remains the member proof.

## Only partly proven

- Full gate on M4 stopped by the pause: 245 files completed, 3517 pass / 1 fail / 10 skip
  (evidence/gate-m4-partial.jsonl). The red is coverage.tsv stale for listFactsSince (10 vs 9), caused by the M4
  activation-trust pin; fix is `bun test/engine-parity/coverage.ts --write`, not done. Guards, typecheck and check:*
  did not run on M4.
- activation-trust: 3 equal + 1 rustKnownGap (lead expected 4/0). Rust persistence consumer refuses raw reads at
  page-state/projections.ts:603 and :746. Owner not decided.
- Remote re-remember of a forgotten claim on Rust refuses at store-members/pages.ts:35 (readPageSnapshot excludePrivate).
- Other open Rust stops: search/fact-relevance.ts:369 (recall --question), content-drift-sweep.ts:106 (embed),
  Rust findCrossEntitySemanticCandidates lacks the GST-6699 coarse ceiling.
- The 16 test pins (evidence/m4.patch) exist only on the paused-wip branch. Ask (c) (journal commit of the
  postgres-unit-arms.txt header fix and pins) is unanswered.

## Carry findings

carry lacks 63e8d4ff29; carry typed members lacked GST-6699 SQL; boundaries doc site count off by one or two;
5b5c5174bc did not update search-privacy.test.ts; check:source-config-leak false positive at engine-sql/source-add.ts:59
(fails on carry alone); activation-trust journal limit becomes 2 projection-queue raw reads on the merged tree.

## Left on local disk only (sandbox, not durable)

/var/tmp/j15/wt (branch vorflux/c1-merged-proof-20261215 = 900a04a180, same as the pushed paused-wip head),
/var/tmp/j15/wt-dbg, addon build (fb9b246b...), /var/tmp/j15/cargo-target, full gate logs, Postgres container pg17j15.
