---
important: data-loss
---
**Files and dates come back too: a restore puts lost files into their repository, and pages without a date keep theirs (#13518, #12502, #12503).**

### Fixed
- `gbrain export --restore-only` puts the lost `db_only` files back into the repository, at the path each page records. It wrote them to `./export` in the current folder, and after one restore with `--dir <repository>` it refused every later one. It never replaces a file, and it leaves out pages that gbrain keeps in the database only and private pages whose file Git doesn't ignore.
- A page without a date of its own keeps its date through `gbrain export` and `gbrain import`, and in the first import or sync of a managed brain. It was dated to the day of the import, so old notes looked new. Pages already dated that way keep that date.
- `gbrain doctor` sees the full backup it asked for. A brain without a Git repository was told to back up again right after `gbrain backup create`; now the check names the archive, for one check interval (30 days by default).

### Changed
- `gbrain export --restore-only` without `--dir` writes into the source's repository, not to `./export`. Add `--dir ./export` for the old place.

Contributed by @DaCal90.

<!-- behavior-change: restore_only_into_repository_13518 -->
