**`gbrain import` refuses an incomplete `gbrain export` instead of importing part of it.**

### Fixed
- An export that fails while publishing (a destination folder it cannot write, a full disk) leaves the files it already wrote and a `.gbrain-export-status` without its final `COMPLETE` line; the docs say not to import it. `gbrain import` ignored that file, so importing such a directory imported only the pages it held, reported success and exited 0 while the other pages were missing. It now refuses a directory whose status file has no final `COMPLETE` line before reading any page, and says to export again into a fresh directory. A complete export, a directory without the status file and a single-file import are unchanged.
