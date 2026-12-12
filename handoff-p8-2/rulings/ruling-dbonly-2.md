EMBER-p8-dbonly-2 = A (07:50 UTC approx). Only test/fixtures/init-rust-disconnect-child.ts gains members; test file byte-unchanged; show fixture diff in READY.
Neutral answers = real fresh Rust brain answers, captured once from real addon run (fresh init --rust --db-only); cite command, addon build, values in commit message.
Fake throws engine_capability_missing for undefined members (Proxy).
Revert-red: remove disconnect call in initRust -> 0/2; restore -> 2/2.
Flagreg c486a08c94 goes into next checkpoint with 7b 9f7deeca95 (2-parent merge), fxe, store-boundary fix unless conflict; name conflict.
Checkpoint report: say init fixes, flagreg, db-only + test, 7b, fxe, store-boundary fix, and whether import slice is in. Push import slice first if ready (C1 lane 79b09e17 waits).
