**`gbrain files redirect` no longer deletes the only copy of a file, and `gbrain files clean` no longer deletes ordinary files that are named like its pointers.**

### Fixed
- `gbrain files redirect` keeps a file when your local storage folder holds that same file instead of a second copy, also through a link. It used to compare the file with itself and then remove it. It names each file it keeps and exits 1.
- `gbrain files redirect` no longer overwrites an ordinary file that has the name of the pointer it wants to write.
- `gbrain files clean <dir> --yes` removes a file ending in `.redirect` or `.redirect.yaml` only when it is a pointer gbrain wrote and the stored file is there, readable and the same. It used to go by the name alone. It names every file it keeps, and exits 1 when a real pointer has to stay.
- `gbrain files clean <dir> --dry-run` makes the same checks, so its count matches what `--yes` removes.
