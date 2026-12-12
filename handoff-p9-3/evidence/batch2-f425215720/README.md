# Batch 2 evidence, vorflux/part9 at f425215720

- b2-412-424/: 412/414 and 424 red, green and revert-red logs (cherry-picks 3212ff8d4d/147e2cc2dc and 831761d45f/d531454cd9).
- d1/: failback link-loss fix (test 81634f65e5 -> e4da440d2a, fix 1e56fd2503 -> ebeb69943e). red-*, revert-red-*, green1/ focused sweep, gates2/ gates.
  - d1/green1/test_part5-rule409-surface-absence.test.ts.log (1/1) predates the revert of an allowlist edit; the final run in b2f-final is 2/0.
  - d1/rrf-*.log: remote-read-floor 1/1 at 7b (cb7f780e47), part 8 (30ff4ddb98) and part 9 (0184bc7b9d). Part 7b's, not part 9's.
- d2/: red logs for the four D2 guards, plus green-gateway and gateway-isolation.
- b2f-final/: gates, the 63-file 2-lane pinned sweep (pg16@sha256:484e8380), edges.tsv at f425215720.
  - Known reds only: raw-sql 5/1 (part 8, c413fda598), remote-read-floor 1/1 (part 7b), engine-swap-kill.serial 8/2 (environment: DATABASE_URL set; 10/0 without), remediation 4/1 (part 8 vorflux-part7b.md line).
