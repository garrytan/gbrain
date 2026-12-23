**`gbrain files redirect` and `gbrain files restore` keep a file that another program saves while they run (#13568).**

### Fixed
- If a program saves a new version of a file at the moment `gbrain files redirect` is about to delete it, the new version stays and the command names it and exits 1. It used to be deleted, while storage only had the older version. A file that appears at the pointer's name in that moment is no longer overwritten either.
- `gbrain files restore` no longer writes over a file that another program creates at that moment, and no longer deletes one at the pointer's name.
- `gbrain files restore` keeps your own files whose names end in `.redirect` or `.redirect.yaml`, pointers you added a note to, and pointers inside your local storage folder. It used to delete them after restoring if they pointed to a stored file. It says when it keeps one, with the reason.

### Known problems
- A tiny gap is left in `gbrain files redirect`, `restore` and `clean`. If a program already has a file open and writes into it in the instant between the last check and the delete, that write is lost. The gap was much longer before.
- On disks without hard links, such as exFAT and some network drives, a program that writes into a file in the instant in which gbrain is creating it can lose that write. This was also possible before, for longer.
- On FAT and exFAT disks, a program that changes a file without changing its size and then sets its old date back can lose that change if it does so while the file is being checked. This was also possible before.
- Because of the extra checks, `redirect`, `restore` and `clean` take about 30 ms longer for each file they remove, or about 2 seconds on a disk that only keeps whole seconds. If you stop them in that moment, the file stays complete under its name plus `.gbrain-` and random letters and digits.
- To be safe, don't edit files in a folder while one of these commands is running on it.
