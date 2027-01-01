---
important: data-loss
---
**A long ID never turns into its neighbor's, and an upgrade moves stored files out of `/tmp` right away.**

<!-- behavior-change: long_numbers_two_fit_14991 -->
<!-- behavior-change: stored_files_copied_at_upgrade_13751 -->

### Fixed
- **Saving a list of post IDs never writes the wrong one.** Two long IDs that differ only in their last digits look the same once an older version has rounded them. When you removed or moved one of two such IDs in a list, 0.60.896.0 and 0.60.897.0 could save the other post's ID in its place, with every digit and so without a sign that it was wrong. The same happened when an item moved to another list of the page. Now a changed list or field gets the digits only where one number of the whole page fits. Where two fit, the number stays rounded. An edit of one item, or a new one beside them, still keeps every digit.
- **`gbrain repair long-numbers` leaves a number alone when two fit.** It could take the ID that an older list had at that place although the list had changed since, and it gave both of two alike IDs the one number that the page's text names. Such numbers are now listed as `places_disagree` or `several_fit` and stay as they are. Already applied it? `gbrain repair long-numbers --class restore` previews taking it back, and a new preview then shows what is certain. A page whose file has an edit you haven't committed keeps its numbers until you commit it and run that again; before, only the database went back. If that run is cut off halfway, a new preview offers the rest. See [Long numbers that lost their last digits](docs/reference/repair-runbook.md#long-numbers).
- **The upgrade itself copies stored files out of `/tmp`.** If your file storage is `local` without a `localPath`, versions before 0.60.897.0 kept the files in `/tmp/gbrain-storage`, which many systems empty at a restart. 0.60.897.0 copied them only when a command next wrote a stored file, so a restart before that could still lose them. `gbrain post-upgrade`, which `gbrain upgrade` runs, now copies them, says how many, and names any it couldn't copy. If that folder is a link to another disk, it copies nothing and tells you the setting to change. Nothing in the old folder is changed or deleted.

Contributed by @DaCal90
