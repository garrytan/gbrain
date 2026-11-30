**`gbrain engine shadow reseed` seeds a shadow copy again in one command, and never deletes the old store.**

### Added
- `gbrain engine shadow reseed --plan` prints the steps and a `plan_hash` and writes nothing. `gbrain engine shadow reseed --yes --expect <plan_hash>` stops shadow mode when it is on, moves the old Rust store and `seed.json` into `retired/<date-time>/` inside the shadow directory, runs the same seed as `gbrain engine shadow seed`, and starts shadow mode again with the sample rates and queue bound it had. The ledger, reports and drills stay where they are.
- It refuses before it changes anything when the brain runs on the Rust engine (that store is the real brain), when there is no finished seed, when free disk is under twice the old store, when another process holds the store, or when the hash is wrong. A run that stops anywhere after its first change (a crash after a rename, the seed's time budget, a failed restart) is finished by running the same command again with the same hash, into the same `retired/` entry.
- One reseed runs at a time per brain: it takes the shadow directory's drill lock (shared with `stop --delete`, the drill and every `seed` run) after the hash is confirmed, reads the plan again under it, and holds the Rust store while it moves. It refuses (`store_symlink`) a store that is, or holds, a symbolic link. With `--json` a stopped run prints one failure document that keeps the seed's typed refusal (such as `seed_reads_limited`), the retirement directory and the retry command.

### Changed
- `gbrain engine shadow seed --reseed`, `status` and `reconcile` now point at `gbrain engine shadow reseed --plan` instead of the four manual steps that deleted the shadow directory.
