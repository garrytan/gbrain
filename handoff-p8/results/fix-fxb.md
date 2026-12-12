# fxB result: pushed head 48f04b769d (origin vorflux/part8-fxb, base 2ec10be9e7). check-master-preserved: PASS (0/8).

| ID | red SHA | green SHA | red log | green log | revert-red log | notes |
|---|---|---|---|---|---|---|
| P8-G1-4 | db071e1b96 | 26428482da | logs/astra/P8-G1-4-red.log | P8-G1-4-green.log | P8-G1-4-revert-red.log | done |
| P8-G1-5 | 3eab002ce8 (+ fixture fix 66539fa0b4) | a0e956b6d3 | P8-G1-5-red.log | P8-G1-5-green.log | P8-G1-5-revert-red.log | fixture-fix commit needed: moved fact collided with the page's fence row |
| P8-G2-5 | existing master test test/chronicle-advisor-source-scope.test.ts | 2553847be0 | P8-G2-5-red.log | P8-G2-5-green.log | P8-G2-5-revert-red.log | red is the existing master test |
| P8-G3-1 | bffb4aa0b2 | bde68b962e | P8-G3-1-red.log | P8-G3-1-green.log | P8-G3-1-revert-red.log | two existing assertions in rust-owner-ipc-confirming-reads.test.ts changed (set 48->50, held-reads map): consequence of the move. master's bumpSourcePurgeEpoch has the same flaw (out of scope) |
| P8-G5-1 | caafaf0636 (shared with G5-2) | ef0c98877d | P8-G5-1-red.log | P8-G5-1-green.log (green for G5-1 case; G5-2 case still red then) | P8-G5-1-revert-red.log | Rust arm, base addon |
| P8-G5-2 | caafaf0636 | 0704561d10 (+ typecheck fix 9e80950ac2) | P8-G5-2-red.log | P8-G5-2-green.log (13 pass) | P8-G5-2-revert-red.log | tally pin 4 -> 6 compared |
| P8-G5-3 | a775ee907f | 9ea5c4fa26 | P8-G5-3-red.log | P8-G5-3-green.log | P8-G5-3-revert-red.log | tally pin 4 -> 5 compared |
| P8-G1-6 | ee71a94d22 | 48f04b769d | P8-G1-6-red.log | P8-G1-6-green.log, -green-rust.log | P8-G1-6-revert-red.log | new member findLiveTakeId on PGLite/Postgres/Rust; rust addon rebuilt, parity 6 equal; tsc 0, cargo fmt/clippy 0 |

Logs are under /var/tmp/p8/logs/astra/.

## Not done
- P8-G2-4 (EMBER-astra63-p8-2, currentHoldIds back to one statement): NOT STARTED (wind-down).

## Uncommitted / not committed (by rule)
- Generated files were regenerated locally and restored, not committed: test/engine-parity/coverage.tsv, internal/docs/designs/rust-engine/status.md, src/shadow/adapter-digests.generated.ts, test/fixtures/goldens/sql-text/_classification.json (needs "findLiveTakeId" under out-of-scope:extract-takes, count 3->4). Until regenerated, test/engine-sql-sql-text.test.ts "EO8 classification" fails and coverage.tsv lacks findLiveTakeId. Run `bun run regen:all` and `bun test/engine-parity/coverage.ts --write`.
- Pre-existing at 2ec10be9e7, not mine: test/engine-surface-coverage.test.ts "no unclassified public members" fails on listCatalogRelations and readCatalogSchemaVersion.
- Not run: full guard suite across all files (a 170-test guard slice had 1 failure, the classification golden above). No Rust unit test added for find_live_take_id; the three-arm parity case covers it.
