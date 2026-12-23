---
bump: patch
important: data-loss
---
**Importing or syncing your notes no longer rewrites them.**

`gbrain sync`, `gbrain import` and the queued import job used to write every note back in gbrain's own form, even when nobody had changed it. In a plain folder without Git there was no earlier copy.

### Fixed
- A note that is already in its source folder keeps every byte when it is imported. Before, the header lost comments, leading zeros (`02134`), trailing zeros (`1.10`), its date format and its key order. The body lost the first line's indentation, trailing spaces, blank lines and Windows line endings (#13398).
- gbrain adds only what the page has and the file doesn't say, which is a tag set in the database or a corrected cell in a facts or takes table. If that would mean rewriting or losing other text, such as your own remark inside such a table, the file stays as it is and the import says so.
- A file whose bytes don't change is not replaced, so its modification time stays too, and importing a clean Git checkout leaves it clean.

### Known limits
- In a Git checkout with Windows line endings (`eol=crlf`), writing to a page can be refused with `source_changed` after a sync corrected a facts or takes table in its note. Nothing is lost. Run `gbrain import <file>` for that note, then write again. Notes the sync didn't change were already refused this way before.

To keep the text an older version changed, run `gbrain config set persistence.receipt_retention_days 365` now. The brain deletes that text 30 days after the import, or after 7 days when its write journal is large ([Text an older version changed](docs/guides/multi-source-brains.md#text-an-older-version-changed)).

<!-- behavior-change: import_keeps_file_bytes_13398 -->

Reported by @DaCal90.
