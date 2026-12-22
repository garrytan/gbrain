---
bump: patch
important: data-loss
---
**Importing or syncing your notes no longer rewrites them.**

`gbrain sync`, `gbrain import` and the queued import job used to write every note back in gbrain's own form, even when nobody had changed it. In a plain folder without Git there was no earlier copy.

### Fixed
- A note that is already in its source folder keeps every byte when it is imported. Before, the header lost comments, leading zeros (`02134`), trailing zeros (`1.10`), its date format and its key order. The body lost the first line's indentation, trailing spaces, blank lines and Windows line endings (#13398).
- gbrain adds only what the page has and the file doesn't say, which is a tag set in the database or a corrected cell in a facts or takes table. If that would mean rewriting other lines, the file stays as it is and the import says so.
- A file whose bytes don't change is not replaced, so its modification time stays too.

### Added
- `gbrain repair import-originals --source <id>` lists the notes whose earlier text an import had read and that differ now. With `--out <new-folder>` it also writes those texts there, byte for byte. It never changes a note or overwrites a file. The brain keeps the texts for 30 days after the import, or 7 days when its write journal is large. The steps are in [Get back text an older version changed](docs/guides/multi-source-brains.md#get-back-text-an-older-version-changed).

<!-- behavior-change: import_keeps_file_bytes_13398 -->

Reported by @DaCal90.
