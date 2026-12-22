**`gbrain files sync` again updates files it uploaded in an earlier run when this run uses a different source (#13280).**

### Fixed
- `gbrain files sync` no longer reports a conflict for a file it uploaded earlier when the file's folder is not a page and the run uses a source other than `default`. Edited files upload again and unchanged files are skipped.
- The same now holds for files recorded on Windows, for a folder synced once from inside a source's folder and once from outside it, and for pictures that also have an image page. An edited picture uploads when the run uses the source its page is in.
- A picture that was edited and imported before the sync now replaces the old copy in storage. It is refused when storage holds bytes that gbrain can't recognise as an earlier copy of that picture.
- A file is still refused when another page has the file's folder name, or had it before a rename or deletion; when the source that recorded it is archived; when `--source` names a different source than that one; and when another folder uploaded a file of the same name under another source.

Contributed by @DaCal90
