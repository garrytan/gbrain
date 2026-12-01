**The nightly shadow replay copies the brain in short pieces, so it no longer holds one long transaction open on a live brain, and a stopped seed resumes on the next run.**

<!-- behavior-change: shadow_replay_seed_pieces -->

### Fixed
- `gbrain engine shadow replay` seeds its two private copies (PGLite and Rust) in short pieces (a Postgres read is cancelled at 55 seconds), with no write to a copy while a read of the brain is open. Before, the seed read the whole brain inside one transaction for as long as the copy took.
- Ctrl-C, SIGTERM or a lost database connection during the seed now stops the run with `seed_partial` (exit 1, code `shadow_replay_seed_partial`). The partial copies and the recording are kept, and the next `gbrain engine shadow replay` resumes from the last checkpoint. A second Ctrl-C quits at once (exit 130).
- The next run seeds the copies again from empty when the partial copies cannot be trusted. That happens after a run killed during a write to a copy, after missing or damaged progress files, for copies made by another addon build or for another database, and after any other seed stop. The recording is kept in every case, but after a seed from empty the calls recorded before it cannot be compared. The report counts them as `pre_cut`, and those made outside a transaction no longer use the replay's 512 MiB read budget, so they cannot push later calls out of the replay.
- Seed stops in the replay keep their safe code, relation and phase, say what happened to the copies, and name `gbrain engine shadow replay` as the next step. When the partial copies cannot be deleted after a failed seed, the run prints the seed's own error and fix, not the deletion error. An unexpected failure prints its error code and a short trace with no paths, row values or connection strings.

### Known limits
- The copies are not one frozen moment of the brain. Calls made while the seed runs are skipped (`boundary`), and more later calls may be labeled `replay_diverged`.
- A hard crash during a write to a copy makes the next run seed that night's copies again from empty, and leaves the replay lock. Check that no replay process is running, remove the file `shadow_replay_busy` names, and rerun.
