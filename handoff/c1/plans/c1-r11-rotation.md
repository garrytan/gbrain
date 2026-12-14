# C1 carry r11 rotation notes (session b6066bcb, 2026-12-14 ~05:40 PST)

Rotated at a clean boundary after 4 compactions. Base the r12 brief on r11 (14321) plus these deltas.

## Heads at rotation (origin)
- vorflux/c1-carry = f8d85207a6
  - 9c59c0a6a7 0d SYNC-ANCHOR (accepted)
  - 7367b0db48 0f ATTACH-ATOMIC (accepted EMBER-c1-109)
  - f8d85207a6 0d2 SYNC-HOLDS (reported, not yet ruled)
- vorflux/c1-carry-handoff = this commit (PR-body notes through f8d85207a6, plus the EMBER-c1-109 process-loss line for 0f)
- vorflux/c1-lw1-red = 318dc7b39f (unchanged)
- Read only: master 1081b910f0; journal 3d9040f1cb; queue 3410366f79

## Rulings
- Latest: EMBER-c1-109. Next ruling number: EMBER-c1-110.
- Confirmation set 56 (unchanged by 0f and 0d2).

## Open decisions sent with the 0d2 DONE
- A. readAccessStore (src/core/access/policy.ts:92) is the next refusal of a Rust sync of an added folder (policy-git.ts:111 <- :325 <- sync/preflight.ts:76). No item and no lane owns it.
- B. review-0d2 P2: the Rust hold adapters read sources and checkpoint rows in separate store calls, not one snapshot. Labelled as a named limit; a fix needs one native read snapshot in rust/.

## Next (r11 work order after 0d2)
0c, 0e, 1e, 3, 3b, 3c, 4c (narrowed by addendum 1 / EMBER-c1-107), 4b, 5, 6 (optional). Re-read 14321 for each item's text.

## Machine notes
- Arms: run each changed test file on pglite, pg17 (:55432), pg16 (:55433), rust (GBRAIN_TEST_RUST_ARM=1); never two arm runs at once.
- Census at f8d85207a6: 2808 pass / 5 fail, all pre-existing (valid_until allow-list, write-request open-state, changelog verbs, moveSlugBindings, write attribution).
- Pre-existing guard failures carry owns (item 0e): engine-sql-dynamic (sweep-reads.ts:110/112/113), silent-read-catches, page-body-readers.
- A new parity file that uses testBackends() needs a line in test/postgres-unit-arms.txt (check:postgres-lanes).
