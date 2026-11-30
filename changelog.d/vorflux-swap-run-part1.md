**`gbrain engine swap --to rust --yes --expect <hash>` can now move a PGLite brain to the Rust engine, but this build refuses every run: the swap stays closed until the swap safety fixes ship.**

<!-- behavior-change: engine_swap_run_part1 -->

### Added
- The swap run checkpoints the brain, fences the old engine against writes, verifies the Rust store against it, switches the config and probes the new route. A run that stops keeps its last state: `--status` shows it and `--resume` continues it. Without `--yes` the command answers `confirmation_required` with the plan hash to approve.
- The plan lists blockers (folder rules and remote callers the Rust engine cannot serve yet), binds them into the plan hash and carries the hash of the readiness policy in force.
- New refusals, all before anything is written: `folder_rules_unserved`, `remote_access_unserved`, `brain_in_use`, `verification_incomplete`, `checkpoint_unavailable` (a Postgres brain; this build swaps PGLite only), `swap_not_open` (before Thu 2026-12-03 00:00 Pacific) and `swap_build_floor` (shadow evidence from an adapter build older than the swap floor).

### Changed
- The swap's write check now scales with how much the brain writes. It needs between 100 and 1,000 compared writes with zero unexplained differences, about 5 days of the brain's own page and link writes. Shadow mode counts every such write (compared or not) and flushes the count to stable storage before the call returns, so the bar never trails the comparisons, even after a host crash. This costs about 3 ms per page or link write while shadow mode runs. A count it cannot write or flush, a call history that holds fewer writes than were compared, or a lost or shortened day of call history in the last 14 days (also after later writes start that day again), leaves the write check without evidence, also after a restart, rather than passing at a lower bar.
- `gbrain engine shadow start` on a brain without managed storage now compares every page and link write (rate 1) unless `--write-sample-rate` says otherwise, so the write check can finish inside the 5-day shadow. The plan says so; each save is about 2x slower while shadow mode runs.

### Fixed
- A brain that turns managed storage on after the plan was read is refused with `managed_storage` before the write fence goes up. The run reads the storage mode under a share lock in the plan it re-reads, in the fence transaction and on resume.
