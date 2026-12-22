---
bump: patch
important: data-loss
---

**A remote agent that reads a page and writes it back no longer deletes text it could not see, or stores the page as a quoted copy of itself.**

### Fixed
- Remote reads hide everything after a facts marker quoted in code, and facts examples quoted in code. Writing that partial text back used to delete the hidden part, including world-visible facts. A remote write that replaces a page now keeps all hidden text or is refused, on `put_page`, `put_pages`, `capture`, `commit_page_upload`, `revert_version` and remote sync. The same goes for a facts table too large for one read window. `edit_page` with `edits` can change the text above a quoted facts marker on pages that are not stored in segments (#13053).
- `commit_page_upload`, `edit_page` and `append_page` now remove the quote fences a remote read adds around a page's own text, as `put_page` already did. They also refuse a tool-call summary that would replace the stored call. Uploads over 24 MiB that carry either one are refused (#13054).
- `secrets.on_write` now checks remote text again after those quote fences are removed, so a secret split across two fences is found.
- A local `edit_page` can no longer change a private fact row that sits below an end marker quoted inside the same facts table.
