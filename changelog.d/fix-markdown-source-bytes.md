---
important: data-loss
---

**Keep unreadable Markdown intact and import its healthy neighbors.**

### Fixed
- Import and sync now name and skip Markdown files with invalid UTF-8 or NUL bytes instead of corrupting text or losing a whole import batch. A later edit cannot write a damaged copy over the original bytes. Files already overwritten need a verified original from history or backup. Reported by @DaCal90 in #11623 and #11622. Contributed by @Masashi-Ono0611 in #11658 and #11627.
