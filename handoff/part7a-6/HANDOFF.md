# Part 7a handoff 6 (throwaway branch, never merge)

PR: https://github.com/garrytan/gbrain/pull/11384, branch `vorflux/part7a-wip`.

## State at handoff (2026-12-10, about 21:55Z)

- HEAD = origin/vorflux/part7a-wip = 2643e7ee642714274ee69a94b8d19713f4d292c9, tree 7440c466e9fa. Working tree clean.
- 2643e7ee64 is the `git merge --no-ff origin/master` (master 43182fdf53, #11416 unit-shard OOM fix) under ruling EMBER-p7-master-43182. No conflicts. `git show --cc` is empty (no hand edits).
- CI on 2643e7ee64: 57 pass, 40 skipping, 0 failing or pending (includes darwin-arm64 smoke and the Rust engine run).
- Full CI dispatch is skipped: the PR has no `full-ci` label. Do not add the label without an instruction.

## Checks done on 2643e7ee64

- typecheck, check:regen-all, check:engine-raw-sql-ratchet, check:silent-read-catches, check:structural-manifest, check:module-size, check:function-size, check:engine-sql-ratchet: all rc=0 (p7a/m-*.txt).
- part7a lane (37 files, merge-base..HEAD; scripts/part7a-lane.sh): 588 pass, 2 skip, 0 fail. gstack-evidence FRESH label=part7a.
- Stress at 68ec373314: test:stress --postgres, 39 files x 10: 390 passed, 0 failed (p7a/stress-full.txt). Later commits are docs and the merge only.
- test/cli-contract.test.ts D5 json contract: 3 cases fail (setup/doctor/value --json "failing invocation exits non-zero"). They fail the same way on pristine origin/master 43182fdf53. Not from this PR; disclose.
- Part 6b 11 members not in src diff vs master: 0 hits. FORMAT_VERSION: 0 hits. sweepStaleRelationships byte-identical. No .pr-body.md.

## Size vs master after the merge

code (src/rust/scripts, non-md, non-test) +4,922 / -807; tests +6,174 / -54; docs +76 / -79; other +8. Inherited from master: 0.

## /ship state

- RUN=/code/.generated_artifacts/part7a-ship-d728b0 (copy in run/). record.md is current.
- Budget ledger rebuilt from record (ship-20261210T185409-a3992e, epoch 2, used=0). Spend before the rebuild is not metered; disclose.
- finish attempt 3 rc=0 (p7a/finish-3.txt, --docs-rechecked). EVIDENCE full DEFERRED.
- push: already_pushed head=2643e7ee64.
- accept: STOP "no test.yml run on 2643e7ee6427". Full lane is deferred to the merge lane under the Dec 9 A2 ruling (green full PR CI on the exact head replaces the local full run). Do not run the full suite locally.
- Pregate record (pregate/7440c466....json): verdict warn (pii.phone.e164 false positives in test/part7-facts-rust-adapter.test.ts lines 180, 187; timing assertion test/held-move-plan-gst2497.test.ts:159).
- receipt write try1: refused review_exclude digest; expected ed2eddff8eb88d22a04d580646d78ca8bc07fee9db68ed5438a3f270f5c34068 (digest moved with the merge and docs).
- receipt write try2 (with that digest): RECEIPT_INVALID, targeted record read f2e50a6fd9 (product patch 151bdead087b) is not the receipt's 29223d461dfc. Commits after f2e50a6fd9 carry docs with numeric claims, so the record does not carry.
- review-scope summary: open=32 (all p1/p2/p3 findings; fix commits carry Review-Finding trailers but rows logged action=open), unbound=4 (p4/p5 have no review-log row; trailers 68ec373314 and 0b135c51d6 name no finding).

## DECISION needed before the receipt

A. Run one read-only full review pass p6 on 2643e7ee64 (5 readers incl. targeted). It refreshes the targeted record and gives a clean review row that can TRAILER_CLEAR the 32 open ids. Needs the owner's round-cap ruling (R51). Recommended.
B. Owner ruled notes (gstack-approvals rule) for the 32 open ids and for the stale targeted record (edit: paths after f2e50a6fd9).

Steps for A are in /memory/knowledge/gbrain/when-working-on-gbrain-from-vorflux.md lines 1666-1678. Note: gstack lib/review-targeted-delta.ts also offers a targeted-only reader via gstack-review-plan when the change since the read is docs class only; the merge adds base paths, so check whether it qualifies.

## After the decision

1. gstack-review-scope summary again; gstack-ship-receipt write --pr 11384 --run part7a-ship-d728b0 --base master --gate @.gstack/tmp/ship-gate.json --issues @.gstack/tmp/issues.json --review-loop @<new> --docs @.gstack/tmp/docs-audit.json --review-targeted @<new> --outside-voice @/var/tmp/p7a/verify/p3-ov.json --review-exclude ed2eddff... --docs-post $RUN/docs/docs-p7a-20261210T211051-post.json --docs-pre $RUN/docs/docs-p7a-20261210T210106-pre.json --budget-record $RUN/record.md --body <file outside repo>. No --pregate (incomplete; disclose).
2. Body: PATCH only the Agent notes (`<!-- gstack:agent-notes -->` before `<details>`), add `Refs #11323` and `Refs #11356`. Live body copy: p7a/pr-body-now.md. Notes must name merge SHA 2643e7ee64 and its reason, size after merge, stress 390/390, lane 588/0/2, cli-contract master failures, rebuilt ledger, review-exclude digest change, A2 deferral, SHIP_RECEIPT.
3. gstack-ship-budget close --run ship-20261210T185409-a3992e; gstack-ship-receipt result --pr 11384.
4. Re-verify CI green on the exact final head. Reply READY. Free rust/target/debug and worktrees.

## Restore on a new machine

- scripts/gs.sh -> /var/tmp/gs.sh; scripts/part7a-lane.sh -> /var/tmp/part7a-lane.sh; p7a/ -> /var/tmp/p7a/; run/ -> /code/.generated_artifacts/part7a-ship-d728b0/.
- gstack-project/ -> ~/.gstack/projects/garrytan-gbrain/; gstack-ship-run/ -> ~/.gstack/ship-runs/ship-20261210T185409-a3992e/; pregate/ -> ~/.gstack/pregate/by-tree/; gstack-tmp/ -> <repo>/.gstack/tmp/.
- gstack pinned at aa6e98214 (1.110.2.0); bun 1.4.4 runtime first on PATH for gstack bins. pg16 container gbrain-test-pg on 5434.
