**Syncing many renamed notes takes less time when their pages were saved without a file path.**

### Changed
- To keep a page when its file is renamed and edited, sync looks up the page that belongs to the old file. It went through all found pages for each file; it now finds them by path or name directly. In a test with 1,000 renamed notes whose pages had no path, this step went from about 1,450 ms to 520 ms on Postgres and 610 ms on PGLite. With paths it takes about as long as before. The same pages are kept.
