**Clear superseded coordinator push refusals on relocated managed worktrees and retire stale managed-root registry records (#12084).**

### Fixed
- Retired obsolete `persistence/managed-roots/*.json` records in `relocatePhysicalRoot` (writing the relocated target record before unlinking the old one) and in `cleanupRetiredManagedMarkers` for hosts upgraded after an earlier relocation so an enclosing parent repository is no longer fenced as a managed canonical worktree.
- Updated `gbrain doctor`'s `bootstrap_push_health` check to recognize when a historical `writer_coordinator_required` refusal on a dirty parent repository has been superseded by a live healthy writer on the relocated canonical worktree matching its origin branch, while keeping the `#6083` fail-closed warning for active, non-coordinator, offline, or out-of-sync failures.
