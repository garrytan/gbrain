# Part 7 rotation handoff — 2026-12-09

## TL;DR
We learned the owned query corrections pass, but full local gates are not green. Resume verification and prerequisite integration only under Ember's holds. Do not claim a PR is ready.

## Pushed cuts
| Cut | Branch | Exact head | Post-push no-undo |
|---|---|---|---|
| 7.1 | vorflux/part7-1-facts | 646a83c1fc7c7a3e455a45c18d6054d5f7856ec9 | PASS 0/134 |
| 7.2 | vorflux/part7-2-facts | e5479c8596c34f39edb7561483c1639b29f29534 | PASS 0/134 |
| 7.3 | vorflux/part7-3-purge | 7a89230e7b89159b152b646b53949da4824681f0 | PASS 0/134 |
| 7.4 | vorflux/part7-4-repair | 1957a298e00bd988612982095afd90e8867ad5b0 | PASS 0/134 |
| 7.5 | vorflux/part7-5-repair | a0cc36747adedf18b1dcbd53c203316684a0835e | PASS 0/134 |

All contain requested master d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8. Old accepted heads remain ancestors. 7.3 and 7.4 are parallel children of 7.2; do not merge purge scope into repair cuts merely to make a linear chain.

## Rule status
1. DONE: A metadata, B chronicle, F slot, G cue, H value projection, J relink fixture, K cron fixture, O actual purge member SQL/binds. Dedicated pins pass. Red/green/revert evidence lives in evidence/rule1-*.md and logs. J/K source was already correct; obsolete own fixtures were replaced and mutation checks discriminate retained behavior. H ANN wrapper remains held. A/B old broad prerequisite fixture remains held, while independent exact-master pins pass.
2. DONE ownership census, HELD integration: owner real branch origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713. Full case/file:line table in evidence/rule2-owner-map.md. P1 initial cut-side reclassification was WRONG: 375 extras include 84 own 7.1 members and 291 other-part members. None is invalid. Corrected in evidence/rule2-p1-boundary.md. Do not restore a 2227-member golden over 2602 live classified methods. No prerequisite goldens were refreshed. 31 original census identities remain HELD, including H ANN overlap after value correction.
3. DONE: exact migrated test blob 9ec14cfff05407dd82b38851de98b24302608817 restored from cutter input379043be4fced323a30c0ce7b61afa1e6fd3e94a. D35 is deleted by that exact source, not rewritten. E36 adds original planner read and keeps >=2. Old test red6 pass/2fail, migrated7pass0fail, revert red6pass2fail. Commit2b4b3700315a027e04bb41548f3d8e74e5daabd9.
4. DONE: one plain master merge at7.1 propagated via plain merges. Normal pushes and post-push no-undo verified.
5. IN PROGRESS: every-cut typecheck passes; each verify has88pass22fail1skip with typecheck separately run. Top rust:build passes. Focused direct PG16 en_US.utf8 and transaction PgBouncer engine-sql-prepare-parity pass4each. Broad unit/serial/slow intentionally interrupted143; not pass/fail assertions. Required-addon missing proof invalid runner environment (DB URL guard before addon load). 21 ordinary Rust parity files attempted, completed comparisons then shared rust-tally fixture failures; remaining Rust/managed/fullE2E not run. No fixes after rotation. See gate report and raw logs.

## Binding holds
- Part6 remains unaccepted: do not merge owner9bf or any unaccepted source head.
- Matcher11227 held under EMBER-part7-matcher-A1 until lands.
- Do not edit test/sync-fence-trend-open-9646.test.ts.
- Master RLS guard files remain exact master; capability/RLS inventory HELD_NOT_RERUN.
- No PR, CI dispatch, bot contact, rebase, amend, stash, reset, force push.
- Ember latest rotation instruction: no new fix round in predecessor after reply. Successor owns further work.

## Portable evidence
- part7-sqlpin-census.md/.json: refreshed43-suite per-cut counts with reused explicit master72 baseline.
- evidence/: approved earlier plan, owner maps, causal source evidence, gate result JSON and scripts, census inputs and181 logs.
- logs/: fail-first, green, revert and verify per-check logs.
- full-gate-logs/: top gate attempts and summaries.
- evidence-commits.bundle: isolated test/evidence commit history, including superseded helper-only O commit and its revert. Integrated source is in five pushed cuts; do not blindly apply superseded branch commits.
- Scripts contain old local paths; update checkout paths when resuming on a new machine. Use only disposable local databases, never production or paid providers. Initial service setup extension transaction failed and was repaired; retain that diagnostic.

## New machine restart
1. Read standing Garry rules and repository AGENTS/CLAUDE instructions. Existing plan and explicit Ember rulings already authorize scope; do not re-plan the same work.
2. Fetch five exact cut branches and this handoff branch. Create worktree at desired cut. Install locked dependencies with Bun1.4.5 and ignore install scripts initially.
3. Use one shared CARGO_TARGET_DIR outside repository, check disk before builds, clean stale targets if over80%.
4. Read final gate report before reusing runner. Correct missing-addon proof environment. Do not regenerate rust-tally or any prerequisite golden without authority.
5. Recreate local pgvector PostgreSQL16 with en_US.utf8 and transaction PgBouncer from preserved setup evidence. Containers from predecessor were removed.
6. Resume incomplete gates with bounded processes. Avoid repeating already passed deterministic checks on unchanged trees unless environment dependence requires it. Preserve all failures.

No active gate processes or disposable service containers remain. No source edits remain uncommitted. Handoff branch carries all evidence; main checkout branch remains7.5.
