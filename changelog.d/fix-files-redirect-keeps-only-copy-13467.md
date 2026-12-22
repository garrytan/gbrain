**`gbrain files redirect` no longer removes the only copy of a file (#13467).**

### Fixed
- `gbrain files redirect` keeps a file when your local storage folder holds that same file instead of a second copy, also through a link. It used to compare the file with itself and then remove it. It names each file it keeps and exits 1.
- `gbrain files redirect` no longer overwrites a file that already has the name of its pointer. A pointer to the same stored file stays as it is.
