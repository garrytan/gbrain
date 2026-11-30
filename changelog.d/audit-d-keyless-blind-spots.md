### Two keyless checks: people undo round trips and a Rust swap-plan adversary

- New category `people-merge-round-trip` ([report](docs/benchmarks/2026-11-29-keyless-blind-spots.md)): on seeded
  brains it promotes, merges, holds and rejects people candidates, undoes each one and checks that everything the owner
  can see reads as before and that a world-scoped remote reader never finds a candidate's private canary. At gbrain v0.60.787.0, promote, hold
  and reject come back exactly; a merge undo lowers the owner page to `agent_written` and leaves a pending proposal.
- New category `swap-plan-adversary`: 50 single changes to a passing readiness document and 19 shadow-directory fixtures
  that gbrain's Rust engine swap plan should refuse. At v0.60.787.0 it refuses 53 and reads READY on 16 (13 of 50 in the
  readiness evaluator, 3 of 19 in the full plan), including a stopped follower and a store that needs a reseed.
- Both run in the offline CI shard with no key. Their promotion rules are frozen and held until gbrain fixes the three
  bugs, which are recorded in [the bug ledger](docs/benchmarks/2026-10-01-wave-bugs.md).
