**A Rust engine shadow seed of a large brain now copies in short pieces and picks up where it stopped, instead of holding one database snapshot open for hours.**

<!-- behavior-change: shadow_seed_resumes_in_pieces -->

### Changed
- `gbrain engine shadow seed` copies each table in key-ordered pieces. Each piece is one read-only transaction capped under 60 s: on PostgreSQL 17 and newer a server `transaction_timeout` plus a client deadline, on PostgreSQL 16 the client deadline only. PGLite has no hard cap; a PGLite brain estimated over 1M rows gets a warning to run large brains on Postgres. Before, a seed held one snapshot open for its whole run, which held back vacuum on every table and failed on any dropped connection.
- A seed that stopped (its time budget, Ctrl-C, a dropped connection, a crash) now resumes from its last checkpoint when you run `gbrain engine shadow seed` again. Before, a rerun refused the partial store and `--restart` started over. `--restart` still starts over.
- `status` shows a seed that did not finish, and `start --plan` and `start --yes` refuse it with `seed_partial` and the next command.

### Added
- A disk check before the seed opens or deletes anything (`seed_disk_short`, `seed_disk_unknown`); `--skip-disk-check` skips it, never the 1 GiB floor checked between pieces.
- `seed --reseed` previews replacing a finished seed; `seed --reseed --yes` moves the old `seed.json`, store, and any progress file or marker a crash left beside them to `retired/<timestamp>/`, deletes nothing, and seeds again.
- `seed.json` records how the copy converges. Writes made during the seed are caught up by shadow mode's follower and first full reconcile, and `convergence.not_caught_up` lists every family of change they cannot catch up, with row counts and when each was observed. A seeded brain with belief_* gap rows still cannot swap.
- One lifecycle lock per brain for `seed`, `start` and `stop` (`seed_busy` when another one runs). Ctrl-C stops at the next checkpoint and exits 130.

### Fixed
- The last step of a seed, which checks the Rust store holds as many rows as were copied, no longer loads every stored row's digest into memory at once. On a synthetic brain of about 20M rows that check pushed the seed process to 14.9 GB; the store now hashes the rows one at a time, in flat memory.
- Reconcile pass records, seed errors and unknown shadow flags no longer echo raw database error text or the values you typed; the raw text goes to a private 0600 trace file.
