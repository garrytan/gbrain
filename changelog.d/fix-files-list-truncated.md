**`gbrain files list` says when it stops at 100 files instead of printing "100 file(s):" as if that were all.**

### Fixed
- **`files list` header** — `gbrain files list` (and `gbrain files list <slug>`) reads at most 100 rows and printed the number of rows it read as the header, so a brain or a page with more files was listed as `100 file(s):` with nothing saying the listing stopped. When more files are stored the header is now `100 file(s) shown; more are stored:`; a complete listing keeps `N file(s):`.
