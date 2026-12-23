---
bump: patch
important: data-loss
---

**The 72-hour purge of deleted pages no longer deletes files, so a note you restored from Git is never silently removed.**

<!-- behavior-change: retention_purge_never_deletes_files_13019 -->

### Fixed
- On a managed brain, the 72-hour purge deleted a file the user had restored from Git but not committed yet, after an agent's `delete_page`, a dream-cycle retirement or a deleting `revert_version`. The purge now removes only the database record and never a file, whatever the delete's receipt says (#13019).
- Files restored this way and then committed are held for your yes by the next sync instead of being settled as deleted without a word. This covers maintenance deletes and deleting reverts as well as `delete_page`, pages with no usable delete receipt, code pages, and older pages whose recorded file path is missing or in an old form. A file you restore just after the purge, before the next sync, is held as well. A source with `canonical: git` asks too, about any file that is still or again in the checkout after its page was purged.

### Changed
- Files that a delete left behind (for example with `sync.write_through` off) now stay in the checkout after the purge. `gbrain pages purge-deleted`, `gbrain maintain --purge`, the `purge` job and the dream cycle's purge phase name each one, so you can delete any whose text should be gone. Later runs of `gbrain pages purge-deleted`, including `--dry-run`, keep listing the ones still on disk. A concept rebuild also leaves the hidden concept's file, where it could delete a file that carried only an edit such as a YAML comment. `gbrain delete <slug> --purge` is unchanged: it removes the file unless `sync.write_through` is off.

### Known limits
- If you restore a purged page's file only after a full sync has seen that it was gone, sync imports it as a new file without asking, as before.
- When a restored file was edited and no longer matches the deleted page, the purge still refuses that page (`source_changed`), as before. The file and the deleted page both stay.
