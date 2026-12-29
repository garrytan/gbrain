---
bump: patch
important: data-loss
---
**A note saved as Windows-1252 or Latin-1 keeps its letters. GBrain no longer writes replacement characters over the file.**

<!-- behavior-change: file_not_utf8_kept_11623 -->

### Fixed
- **GBrain leaves a file alone when it can't read all of its bytes (#11622).** GBrain reads a byte that isn't UTF-8 as U+FFFD, and the page holds that text. The next tag, fact, timeline entry, take or append then wrote the replacement characters over the user's file, and the letters were gone. Now such a write is refused. On a brain with managed writes nothing is saved, and the answer is `source_changed` with the reason `file_not_utf8`. On other brains the change is kept in the database where that writer already allows it, and the file is skipped. Text that has no replacement character, such as a page you send whole, still replaces the file.
- **Sync still reads the file and never rewrites it.** The page shows U+FFFD for each letter GBrain couldn't read, until you save the file as UTF-8 and run `gbrain sync --source <source>`. `visibility: private` in such a file counts.
- **One file with a NUL byte no longer stops an import.** On a brain with managed writes only that file is rejected, with its line number. The others are imported.
- **Not covered yet (#11623):** text that isn't UTF-8 and is piped into `gbrain put`, `gbrain capture` or `gbrain report` is still saved with replacement characters.

Contributed by @DaCal90 and @Masashi-Ono0611.
