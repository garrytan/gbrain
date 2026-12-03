**Keep untracked directories under enclosing Git repositories scoped to themselves on `gbrain sources add --force`, allow classic brains to run read-only `gbrain import` on another brain's managed directory, and name the blocking ownership marker on cross-brain `sources add` refusals.**

<!-- behavior-change: sources_add_owner_marker_gst4933 -->

### Fixed
- Stopped `localRoot`, `claimWorktree`, `claimedWorktreeRoot`, and plain-directory `gbrain sync` from hoisting an untracked subdirectory under an enclosing Git repository (such as a dotfiles `$HOME`) to the enclosing repository root, preventing ownership markers from landing in the enclosing repo and blocking unrelated sibling folders in another brain.
- Allowed classic and `--db-only` brains to run read-only `gbrain import <dir>` on a directory marked by another brain when every covering ownership and managed marker verifies as a foreign `brain_id` and this brain has no overlapping registered `local_path`, while keeping legacy filesystem writes and unverified, overlapping, or same-brain markers refused with `writer_coordinator_required`.
- Enriched local `gbrain sources add` and `gbrain sources writer claim` (and dry-run) cross-brain refusals with detail `foreign_ownership_marker` naming the blocking parent reservation (`.gbrain-owner-<sha256>.json`) and stamp paths, the owning `brain_id`, and safe exits (`gbrain import`, deactivating the live owner, or removing the named markers only after confirming the owning brain is retired) while keeping remote `automaticClaim` refusals path-free.
