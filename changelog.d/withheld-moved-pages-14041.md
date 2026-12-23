**After a large move, sync no longer deletes the old pages it couldn't join, and it says how to join them.**

### Fixed
- An older version could leave a note in the brain twice after many files were moved at once: the old page stayed next to the new one. `gbrain repair moved-pages` joins such pairs. If it couldn't join some, or stopped halfway, the next sync deleted the old pages that were left, with links added by hand, and said nothing. Sync now keeps them and names them until you join or delete them. The message about withheld deletions names the repair instead of only the switch that deletes everything. (#14041)
- `gbrain delete` works for a page that sync kept this way although its file is gone. Before, it refused, although several messages recommended it.

<!-- behavior-change: sync_keeps_moved_pages_14041 -->
