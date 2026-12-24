---
bump: patch
---

**An agent can write to a page again when Git checks its note out with Windows line endings.**

### Fixed
- With `eol=crlf` or `core.autocrlf` set, gbrain took every synced note for one somebody had edited and refused to write to its page (`source_changed`). It now asks Git: a note that differs from the commit only in the line endings Git converts is unchanged, and the write goes through. The note then has Unix line endings in your folder until Git checks it out again; `git status` stays clean. A note somebody really changed is still refused (#13834).
