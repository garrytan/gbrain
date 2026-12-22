---
bump: patch
important: data-loss
---

**A remote agent that reads a page and writes it back no longer stores the page as a quoted copy of itself.**

### Fixed
- `commit_page_upload`, `edit_page` and `append_page` now remove the quote fences a remote read adds around a page's own text, as `put_page` already did. An upload over 24 MiB that carries such a fence is refused, because it is stored as sent. Two rare cases still store the fence. One is a quoted title in `edit_page` frontmatter text, the other a page that already stores a quote of itself, where `edit_page` uses its text as sent (#13054).
- `commit_page_upload` and `edit_page` refuse a write that puts a tool-call summary from a read in place of the call the page stores. A summary that replaces no stored call is saved as ordinary text (#13054).
- `secrets.on_write` now checks remote text again after those quote fences are removed, so a secret split across two fences is found.
- A line a person wrote above such a fence, like `[observed manually] Keep this note.`, is kept. `put_page` used to delete it with the fence. Only the date line a read writes is removed.
- Write checks run in the same order on every route.
