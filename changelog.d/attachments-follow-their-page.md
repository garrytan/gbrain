---
important: data-loss
---
**Files attached to a page are deleted with the page or its source, and a purge no longer deletes a file that another upload is using.**

### Fixed
- A purge could delete a stored file that was not the one it meant: one that had been uploaded again a moment before, or one at the same path in a storage the brain moved to later. Now GBrain deletes a stored file only when no page and no kept copy names it, the brain still uses the storage it was attached in, and the storage still holds exactly the attached bytes. An upload that finds its file gone or replaced before it is recorded says so instead of recording a file that isn't there (#13224).
- `gbrain pages purge-deleted`, `gbrain maintain --purge` and a submitted `purge` job left the files attached to the purged pages in the file storage, with nothing naming them any more. They now delete them (#13109). A page whose kept copy can still be brought back keeps its files.
- `gbrain sources remove` and `gbrain sources purge` left the attached files of the whole source behind. They now delete them too; `--keep-storage`, now also on `sources purge`, leaves them and names them (#12790).
- As with `gbrain delete <slug> --purge`, only attached files are deleted. A file stored from your notes folder, or one stored before GBrain recorded the difference, stays and is named together with the command that deletes it.
- A file that could not be deleted, because the storage didn't answer or gbrain stopped halfway, stays on record, and the next purge or source removal tries again.

Reported by @DaCal90.

<!-- behavior-change: attachments_follow_their_page_13109 -->
