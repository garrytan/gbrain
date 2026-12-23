---
bump: patch
---

**`gbrain library index` finishes on ordinary folders: with a README in them, with exact copies, or with thousands of files.**

### Fixed

- An archive without a `library.manifest.json` no longer stops at a file that isn't part of it, such as a README, a `.DS_Store` or a macOS `._` file. The index passes over it, names it, and a search that finds nothing says the archive has files that weren't read. A damaged record still stops the index, and the error now names the file.
- Two files with the same content are indexed once instead of ending in `UNIQUE constraint failed`. If the first one is removed, the other takes its place.
- An archive with more files than one run may request (5,000 by default) now finishes when you run the command again. Every rerun used to spend its requests on checking the files it had already read.
- A second run reads nothing when the store lists times more precisely than it reports them for one file and the file's ETag is the same.

When you add, change or remove a file in an archive, the next run still reads the whole archive again, with or without a manifest.
