---
important: data-loss
---
**Purging a page no longer deletes the only copy of a file from your notes folder.**

### Fixed
- `gbrain delete <slug> --purge` deleted every stored file the page had from the file storage, also one that `files upload-raw`, `files mirror`, `files redirect` or `files sync` had stored from the notes folder and whose original was gone. Now it deletes only the files that were attached to the page with `files upload` or `file_upload`. The answer names every file it kept (`purge.blobs_kept`, `kept_files`) and the command that deletes it. `gbrain pages kept erase` does the same (#13447).
- Files stored before this version don't say whether they were attached, so a purge keeps and names them too.
- `files sync`, `upload-raw`, `mirror` and `redirect` stop with `permission_denied` when the database login can't change the kept copies of deleted pages, instead of leaving a later purge to delete the file.

### Added
- `gbrain files remove <storage-path>...` deletes stored files that no page has any more. It asks first, and refuses a file that a page or a kept copy of a deleted page still has. When `files sync` finds an older stored file at the same path, it names this command.

Contributed by @DaCal90.

<!-- behavior-change: purge_keeps_only_copies_13447 -->
