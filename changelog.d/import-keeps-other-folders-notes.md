---
important: data-loss
---
**Importing or syncing a second folder no longer replaces the notes and files of the first one when both have files with the same names.**

### Fixed
- **`gbrain import <folder>`.** A note is named after its path inside the folder, so `people/ann.md` of two folders became one page, and the second import replaced the first note and reported success. Now the first note stays, the run reports an error that names both files and exits 1, and everything else in the folder is imported. This goes for notes, code files, images and converted documents, with and without managed writes. It goes for folders inside the source's own folder too (`brain/clients/acme`, then `brain/clients/globex`). It goes for a page that began as a captured note as well: from its first folder import on, `gbrain get` names the imported file as its origin. To keep both, rename the refused file or import the folder into a source of its own (`gbrain sources add <id> --path <folder> --force`, then `gbrain import <folder> --source <id>`). To let the new folder win, add `--fresh`. A folder that was moved or renamed goes on as before. With managed writes, an image or code file in the source's own folder is kept in the same way.
- **`gbrain files sync <folder>`.** The same for stored files: `contracts/contract.pdf` of a second folder replaced the first one in the storage, where no older version is kept. Now the stored file stays and the sync reports a conflict. `--yes` replaces it. A file stored by an earlier GBrain names no folder, so if you edited one since, its next sync asks for `--yes` once.

**If an import already replaced a note of yours:** if the first folder still exists, `gbrain import <first folder> --fresh` brings its notes back, and from then on they stay. Otherwise the earlier text is kept with the page: rename the file in the second folder (or its next import replaces the note again), then `gbrain history <slug>` lists the versions and `gbrain revert <slug> <version> --force` brings one back. A replaced file in the storage can't be brought back from there; sync the first folder again with `--yes`.

<!-- behavior-change: second_folder_keeps_first_14030 -->

Contributed by @DaCal90.
