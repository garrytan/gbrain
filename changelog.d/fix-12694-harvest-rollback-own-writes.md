---
important: data-loss
---
**`gbrain skillpack harvest` no longer deletes files it did not write.**

### Fixed
- A privacy-lint hit now rolls back only the files that run wrote, plus the folders it created. Before, `--overwrite-local` over a skill gbrain already had could delete the whole existing skill folder, and a new skill's hit could delete an existing file named in its `sources:`. Contributed by @DaCal90 (#12694).
- The privacy lint scans only the files the run wrote, so gbrain's own unchanged copy can no longer fail a harvest.
- `filesCopied` and the `files:` line list only written files. The command says so when gbrain already has every file.
- A harvest that stops part-way (a failed write, a refused target or a malformed private-patterns file) now removes what it wrote, instead of leaving a half-copied or unscanned skill behind.
