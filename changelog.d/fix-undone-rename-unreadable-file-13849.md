---
bump: patch
---

**One new note that starts with a line like `--- draft` no longer stops `gbrain sync` for its whole source.**

### Fixed
- After a rename that sync had put on hold was undone, sync compares the page with the new file that has the held name. A new file whose first line is `---` followed by another word, such as `--- draft` or `---toml`, made that comparison fail, so `gbrain sync` and `gbrain sync --full` stopped with "Unsupported frontmatter language" and imported nothing from the source. Sync now holds only that file, as it holds any note it can't read, and imports the rest. The original note keeps its page. The comparison is new and was in no earlier version. (#13849)

Contributed by @DaCal90.
