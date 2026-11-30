**With Rust shadow mode on, a large store that takes long to open no longer makes the shadow child restart in a loop, and an interrupted shadow seed resumes even when the brain changed under its last import call.**

<!-- behavior-change: shadow_child_open_deadline -->

### Fixed
- A shadow child that is still opening its store sends heartbeats, so the supervisor no longer kills and restarts it as hung. The open has a 4 hour limit; past it the child exits with status 75 and mirroring turns off with `store_open_timeout`, with no restart and the store kept. Read `gbrain engine shadow status`, `child.log` and `faults.jsonl`, fix the cause, then retry once from a fresh serving process. The heartbeat shows the child is alive, not that a long repair is advancing.
- After a child ran healthily for 5 minutes, the restart wait goes back to its minimum instead of growing. The 5-exits-in-10-minutes limit is unchanged.
- When a call to the shadow child times out, the serving process tells the child to skip it if it is still queued. A call already running finishes and its answer is dropped.
- An interrupted `gbrain engine shadow seed` resumes when the brain changed under its last import call, and a replay the store refuses on a known race defers that piece to catch-up (listed under `deferred`) instead of stopping with `seed_import_failed` on every run. Any other refusal still stops.
- A slow replay read on resume now shrinks and retries like a copy read, then stops with `seed_piece_timeout` and keeps its place.
- The seed refuses a row over the per-row size cap wherever it sits in a read, not only when it is first.
- `gbrain engine shadow seed --restart` checks that the login reads every owner-only mark before it deletes the partial store. A login that cannot stops with `seed_marks_unreadable` and the store is kept, including when access changes while the store is still opening. If that check's transaction fails after the store was renamed away, the deletion is finished and reported, and the next seed starts from the beginning.
- When `status` says a brain needs a reseed, the steps are now `gbrain engine shadow stop`, then `gbrain engine shadow seed --reseed --yes` (which keeps the old store under `retired/`), instead of deleting the whole shadow directory.
- The shadow seed benchmarks no longer overwrite a trace or write one for a refused run, refuse a used run directory or a busy run with a typed record that says nothing changed, and on `--resume-home` refuse a home outside the work directory or one a seed child still uses, even through a symlinked or relative path.
- While the shadow child opens a slow store, the serving process stops handing it mirrored reads once the pipe holds more than its byte budget, so the serving process cannot grow without bound during a long open. If the serving process goes away during the open, the child starts its shutdown deadline at once instead of holding the store for the whole open limit.
- A queued `relationDirty` or other write that the serving process gave up on is no longer skipped, so a valid coverage mark cannot stay valid after the marks check failed. Only queued reads and probes are skipped.
- If `gbrain engine shadow seed --restart` removes the partial store and then fails the marks check, the `--json` result now says the store was removed and names plain `gbrain engine shadow seed` as the next step.
- A seed that stops on its budget inside the replay of an interrupted import call now records that stop, so a second stop in a row reports `no_progress` with the budget to raise.

### Added
- The shadow child keeps a content-free record of its calls in `<shadow dir>/calls/<UTC day>.jsonl` (0600 files): rpc calls, exclusive reads and applies of 1 s or more, with method, relation, operation kind, wait and run times and outcome, never keys, rows or arguments. A day file stops at 64 MiB and only the newest 14 are kept.
