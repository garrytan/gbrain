---
important: data-loss
---
**Asking to preview skill history cleanup no longer deletes old revisions.**

### Fixed
- `prune_skill_revisions` now refuses `dry_run: true` before removing revisions or expired leases. Use `get_skill_retention` to see how many revisions are eligible.

<!-- behavior-change: skill_prune_refuse_preview -->
