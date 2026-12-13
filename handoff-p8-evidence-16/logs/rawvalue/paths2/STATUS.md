# paths2 (MF-1): claimed effects with a reserved key

Branch `vorflux/part8-rawvalue-paths2`, off `719e8d859c` (paths stays at `719e8d859c`).

- `5814a029cc` test only: native `persistence::head_blocker::tests::part8_head_blockers_reserved_effect_{data,outcome,recovery,claim_owner}` and two parity cases in `test/engine-parity/part8-83-served.test.ts` (reserved effect data beside longer keys after a claim stamp; a parked target with a reserved key feeding the git-gap census after a claim stamp).
- `af30876132` fix: `persistence/effects.rs:44-63`, the four EffectRecord attributes (data, outcome, recovery, claim_owner) move to `crate::jsonb::plain::de_value` / `plain::de_opt_value`. Same key order (`super::order`).

| run | addon / tree | result |
|---|---|---|
| native red | 719e + 5814a tests | 0 pass / 4 fail, all `store_corrupt` "a stored record is not valid JSON: expected ident at line 1 column 2" at head_blocker.rs:354 (`native-red-719e.log`) |
| native green | af30876132, whole `persistence::head_blocker::` module | 10 / 0 (`native-green-head-blocker.log`) |
| native revert-red | af30876132 with the fix hunk reversed | 6 pass / 4 fail (the 4 new cases), tree restored clean (`native-revert-red.log`) |
| gbrain-store all | af30876132, `--no-fail-fast` | 3620 passed, 1 failed: `key_registry` `the_scan_sees_the_kinds_it_exists_to_tell_apart`, pre-existing (fixed on batch3 by `ed9c27411a`, see `logs/b3kr/`) (`native-store-all.log`) |
| parity red | p8-paths.node (719e Rust) | part8-83-served 9 pass / 2 fail; both new cases fail on Rust only: readHeadBlockerRows and readGitGapSourceRows "a stored record is not valid JSON: expected ident at line 1 column 2" (`parity-red-719e.log`) |
| parity green | p8-paths2.node (af30876132 Rust) | 59 / 0 over part8-83-served, effect-claim-stamp-direct, effect-settle-direct, persistence, remirror-effects-direct, idle-probe-direct (`parity-green.log`) |
| parity revert-red | p8-paths.node | 57 / 2, the same 2 new cases (`parity-revert-red.log`) |
| clippy `--all-targets --all-features --locked -D warnings` | af30876132 | rc 101: one error, collapsible_if at jobs.rs:1981, pre-existing in the 719e base (batch3 has the fix `1d6f26df16`); nothing else (`clippy.log`) |
| fmt, tsc, check:regen-all, coverage --write | af30876132 | 0, 0, 0, 0; coverage 1465/1673, no further change (`coverage-final.log`) |

Tally note: persistence.test.ts shows "27 stopped on a typed refusal" on green and revert alike (unchanged by this branch).

The decoder audit is in `AUDIT.md` beside this file.
