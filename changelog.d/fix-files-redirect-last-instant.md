**`gbrain files redirect` and `gbrain files restore` keep files that change while they run (#13568).**

### Fixed
- If a program saves a new version of a file at the moment `gbrain files redirect` is about to delete it, the new version stays and the command names it and exits 1. It used to be deleted, while storage only had the older version. A file that appears at the pointer's name in that moment is no longer overwritten either.
- `gbrain files restore` no longer writes over a file that another program creates at that moment, and no longer deletes one at the pointer's name.
