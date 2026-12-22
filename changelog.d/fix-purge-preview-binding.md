---
bump: patch
important: data-loss
---

**Purging a fact now deletes only what you were shown.**

### Fixed
- `gbrain forget <id> --purge --dry-run` lists every fact it would delete, not only how many. A fact that differs from the one you named, such as `5ms` next to `-5ms`, is printed in full. It also names the pages it would edit.
- `gbrain forget <id> --purge --yes` now needs `--expect <revision>`, which the dry run prints. If anything was saved or changed after that dry run, the purge refuses and deletes nothing. Before, it made a new dry run, did not show it, and deleted what that one found.

<!-- behavior-change: purge_yes_needs_expect_gst7232 -->
