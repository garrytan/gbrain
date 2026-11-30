**`gbrain engine shadow reseed` seeds a shadow copy again in one command, and never deletes the old store.**

### Added
- `gbrain engine shadow reseed --plan` prints the steps and a `plan_hash` and writes nothing. `gbrain engine shadow reseed --yes --expect <plan_hash>` stops shadow mode when it is on, moves the old Rust store and `seed.json` into `retired/<date-time>/` inside the shadow directory, runs the same seed as `gbrain engine shadow seed`, and starts shadow mode again with the sample rates and queue bound it had. The ledger, reports and drills stay where they are.
- It refuses before it changes anything when the brain runs on the Rust engine (that store is the real brain), when there is no finished seed, when free disk is under twice the old store, when another process holds the store, or when the hash is wrong. A seed that stops on its time budget is finished by running the same command again with the same hash.

### Changed
- `gbrain engine shadow seed --reseed`, `status` and `reconcile` now point at `gbrain engine shadow reseed --plan` instead of the four manual steps that deleted the shadow directory.
