**`gbrain files url` and the `file_url` tool now return a working link for a local file whose name holds `#`, `?` or `%`.**

### Fixed
- With local file storage, the URL was built as `file://` plus the raw path. A file stored as `raw/my photo #1.png` came back as a link that opens `raw/my photo ` (everything after `#` read as a fragment), and `?` or `%` broke the link the same way. The URL is now built with `pathToFileURL`, so it always names the stored file. Path traversal is still refused before the URL is built. `gbrain files clean`, `restore` and `redirect`, which read the storage folder back from that URL, now decode it with `fileURLToPath`.
