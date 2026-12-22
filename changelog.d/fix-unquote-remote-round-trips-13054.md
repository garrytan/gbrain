---
bump: patch
important: data-loss
---

**A remote agent that reads a page and writes it back no longer stores the page as a quoted copy of itself.**

### Fixed
- `commit_page_upload`, `edit_page` and `append_page` now remove the quote fences a remote read adds around a page's own text, as `put_page` already did. An upload over 24 MiB that carries such a fence is refused, because it is stored as sent. A quoted title in `edit_page` frontmatter text is still stored with its fence (#13054).
- `edit_page` refuses an edit that carries such a fence when the page already stores a quote of itself, because the edit could change the wrong copy. The error says to save the whole page instead, and that works.
- `commit_page_upload` and `edit_page` refuse a write that puts a tool-call summary from a read in place of a call the page stores. The error names the call and says how to change it on purpose in two saves. A summary saved next to its unchanged call is ordinary text. A text with a summary and more than 200,000 different calls or summaries is refused, because it can't be compared (#13054).
- `secrets.on_write` now checks remote text again after those quote fences are removed, so a secret split across two fences is found.
- A line a person wrote above such a fence, like `[observed manually] Keep this note.`, is kept. `put_page` used to delete it with the fence. Only the date line a read writes is removed.
- Write checks run in the same order on every route.
