# fxC part 8 fixes (branch vorflux/part8-fxc, worktree /code/garrytan/gbrain-fxc, base 2ec10be9e7, head 9758e3153e)
Test-oracle findings: no production change. Red and green share one commit (the test change); red = new test on the mutant, revert-red = old test text on the same mutant (passes), green = new test on the real code.
Logs: /var/tmp/p8/logs/astra/<ID>-{red,green,revert-red}.log

| ID | red SHA | green SHA | red log | green log | revert-red log | notes |
|---|---|---|---|---|---|---|
| P8-G3-4 | dcf468b7c2 | dcf468b7c2 | P8-G3-4-red.log | P8-G3-4-green.log | P8-G3-4-revert-red.log | federated rows unsorted; global order and a limit 1 offset 1 page pinned; mutant ORDER BY source_id; Rust tally unchanged |
| P8-G3-5 | 1707e0a26f | 1707e0a26f | P8-G3-5-red.log | P8-G3-5-green.log | P8-G3-5-revert-red.log | refusedWith() pins code/constraint/type (23503 fkey, 22003 smallint, 22003 integer); Rust scenario is latent (calibration members unserved on Rust) |
| P8-G3-6 | 8e6b99d063 | 8e6b99d063 | P8-G3-6-red.log | P8-G3-6-green.log | P8-G3-6-revert-red.log | new unchanged-v350 case pins RUST_V2 hashes; red and revert-red used the mutant Rust addon (/var/tmp/p8/addon-fxc-g36mut.node, fingerprint.rs EnUs arm); Rust source restored |
| P8-G4-1 | b6d0670ea9 | b6d0670ea9 | P8-G4-1-m1b-red.log, P8-G4-1-m1c-red.log | P8-G4-1-green.log | P8-G4-1-m1b-revert-red.log, P8-G4-1-m1c-revert-red.log | per-case {caught, terminal} pins: readPageIndexingState/pages caught then returned (cycle, rejected, failed-hold, nudge); accept ends executeRaw/raw_sql; ledger-drop is compared; 4/6 tally unchanged |
| P8-G4-4 | 20d638e7ff | 20d638e7ff | P8-G4-4-red.log | P8-G4-4-green.log | P8-G4-4-revert-red.log | other-installation/epoch read while token live; live epoch-2 token asserted |
| P8-G4-8 | 501c6dd088 | 501c6dd088 | P8-G4-8-red.log | P8-G4-8-green.log | P8-G4-8-revert-red.log | ordered variants keep native order; roster sort removed; first_two_ids pinned |
| P8-G4-9 | 9cf18b08f0 (+ 9758e3153e typecheck fix) | 9758e3153e | P8-G4-9-red.log | P8-G4-9-green.log | P8-G4-9-revert-red.log | full-row compare for files, plain source, git-gap batch; newest order by slug; exact type pairs; mention read stays sorted (no ORDER BY in reader); Rust 5 equal |
| P8-G4-11 | a7b7ff7ef8 | a7b7ff7ef8 | P8-G4-11-red.log | P8-G4-11-green.log | P8-G4-11-revert-red.log | rustStop pins listCoveredSources/persistence_journal and executeRaw/raw_sql; probe m11 fails new test, passes old; header fixed; Rust 0 equal / 2 stopped |

Checks: `bun run typecheck` rc=0 (0 errors) at the head; no Rust source committed (no cargo fmt/clippy needed); rust/target cleaned; DB gbrain_fxc dropped; worktree clean.
Notes: the Garry Tan knowledge file was only partly read (about 1 MB). harness.ts untouched (P8-G5-40 out of scope). Nothing pushed.
