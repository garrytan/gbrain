**Merging two pages of the same file no longer loses what only one of them holds.**

<!-- behavior-change: duplicate_merge_refuses_loss_13156 -->

This is a critical fix. A merge could lose data for good. Upgrade to this release.

### Fixed
- When two pages record the same file and hold the same text, `gbrain sync` merges them by itself. It now leaves both pages when the one it would hide holds something of its own, such as a take, a fact saved only in the database, a link a person made, or the same claim from someone else. Only that file waits, the rest of the source syncs, and the hold names what would be hidden and which page to keep. (#13156, #13495)
- `gbrain repair origin-twins`, `legacy-twins` and `moved-pages` refuse such a merge in the same way.
- Merged pages now stay until you purge them. A merge deletes nothing, and the merged page keeps, hidden, everything that did not move to the kept page, so `gbrain restore` brings it back at any time. Before, the automatic cleanup removed it for good after 72 hours. Pages merged before the upgrade are kept too, unless the cleanup already removed them. One limit applies to every page over 1 MB: GBrain keeps its five newest large versions, so restoring or changing such a page drops the oldest one, as before.
- A fact that moves in a merge keeps its trust level and who wrote it.

### Changed
- Two other kinds of deleted page also stay until you purge them, because GBrain can't always tell them from a merged page: one that was merged earlier, restored and then deleted, and one that you restored or wrote to and hid again by undoing that. An undo made before the upgrade left no trace, so such a page can still expire after 72 hours.
- One case still loses data, as before: if a new file reuses a merged page's name and you later delete that file, the page expires after 72 hours together with the older history of the merged page. To keep that history, give the new file another name, or restore the page within 72 hours.
- `gbrain pages purge-deleted --yes` keeps all of these pages and says how many. Add `--include-merged` to remove them too. Without `--yes`, the command counts them before it asks. It removes only the pages it asked about, not one that expires while you answer.
- When you purge a page for good with `gbrain delete <page> --purge`, the answer names each hidden copy of pages merged into it and the command that removes it.
- The hidden copy stays in the database under its old name; `gbrain list --include-deleted` shows it, and once the kept page is purged, `gbrain delete <page> --source-id <id> --purge` removes it.
- If several machines share one brain, update every machine. The automatic cleanup of an older gbrain (v0.60.881.0 is tested) keeps pages this version merged. But when an older gbrain merges two pages itself, it still deletes rows, and its `gbrain pages purge-deleted --yes` still removes merged pages.
- [The repair guide](docs/reference/repair-runbook.md#origin-twins) explains how to find a merged page and bring it back. The restore command in the merge receipt's note now works as printed.
