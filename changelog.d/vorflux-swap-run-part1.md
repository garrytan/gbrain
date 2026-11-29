**`gbrain engine swap --to rust --yes --expect <hash>` can now move a PGLite brain to the Rust engine, but this build refuses every run: the swap stays closed until the swap safety fixes ship.**

<!-- behavior-change: engine_swap_run_part1 -->

### Added
- The swap run checkpoints the brain, fences the old engine against writes, verifies the Rust store against it, switches the config and probes the new route. A run that stops keeps its last state: `--status` shows it and `--resume` continues it. Without `--yes` the command answers `confirmation_required` with the plan hash to approve.
- The plan lists blockers (folder rules and remote callers the Rust engine cannot serve yet), binds them into the plan hash and carries the hash of the readiness policy in force.
- New refusals, all before anything is written: `folder_rules_unserved`, `remote_access_unserved`, `brain_in_use`, `verification_incomplete`, `checkpoint_unavailable` (a Postgres brain; this build swaps PGLite only), `swap_not_open` (before Thu 2026-12-03 00:00 Pacific) and `swap_build_floor` (shadow evidence from an adapter build older than the swap floor).

### Fixed
- A brain that turns managed storage on after the plan was read is refused with `managed_storage` before the write fence goes up. The run reads the storage mode under a share lock in the plan it re-reads, in the fence transaction and on resume.
