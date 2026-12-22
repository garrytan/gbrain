**`gbrain files sync` updates files it uploaded itself again, whatever source the run uses (#13280).**

### Fixed
- `gbrain files sync` no longer reports a conflict for a file it uploaded earlier when the file's folder is not a page and the run uses a source other than `default`. Edited files upload again and unchanged files are skipped.
- The same now holds for files recorded on Windows, for a folder synced once from inside a source's folder and once from outside it, and for pictures that also have an image page.
- A file is still refused when a page in any other source has, or had before a rename or deletion, the file's folder name, when `--source` names a different source than the one that recorded the file, and when another folder uploaded a file of the same name under another source.

Contributed by @DaCal90
