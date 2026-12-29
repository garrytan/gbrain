---
important: regression
---
**A brain whose folder was copied, restored, moved or cloned again says so, and one safe command puts it right (#7671).**

### Fixed
- After a copied home, a renamed notes folder, a fresh clone or an older backup, a save now says that nothing was saved and names one command, `gbrain sources set-path <source>`. Before, it named a transfer in two steps or a symlink, `remember` only said that the write failed, and what an agent had handed in was gone.
- That command never lets older text win: where a page's file is older than the database, the database's text stays, and no later sync replaces it or brings a deleted page back.
- Only the folder confirmed last can write. Another copy of it is refused at its next save or sync, on another computer too. Contributed by @DaCal90.
- A restored backup or a copied disk at the same path keeps saving by itself when it is a local (PGLite) brain on its own computer and every page agrees with the database.
- A PGLite home copied to a new path opens its own database. Before, the first save went into a new, empty brain at the old path.

### Changed
- `gbrain sources set-path <source>` works without a folder (it means the recorded one), follows a moved folder without a symlink, and reports the pages that differ in `folder_check`.

<!-- behavior-change: saves_after_copy_7671 -->
