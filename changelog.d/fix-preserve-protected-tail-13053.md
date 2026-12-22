---
bump: patch
important: data-loss
---

**A remote agent that reads a page and writes it back no longer deletes text it could not see, or stores the page as a quoted copy of itself.**

### Fixed
- Remote reads leave out private rows and unreadable lines of a facts example quoted in code, and everything after a facts begin marker that has no end marker (often one mentioned in code). Writing that partial text back used to delete the hidden part, including world-visible facts. A remote write that sends a page's text now keeps all text its reader was not shown or is refused, on `put_page`, `put_pages`, `capture`, `commit_page_upload` and `revert_version`. An example whose rows the read all shows is saved as before. A page whose facts table is too large for one read window is refused too. `edit_page` with `edits` can change the text above such a marker. Sync is unchanged, so a synced file can still drop text its author removed (#13053).
- `commit_page_upload`, `edit_page` and `append_page` now remove the quote fences a remote read adds around a page's own text, as `put_page` already did. They also refuse a tool-call summary that would replace the stored call. Uploads over 24 MiB that carry either one are refused. Two rare cases still store the fence. One is a quoted title in `edit_page` frontmatter text or in unusual YAML, the other an owner's page that already stores a quote of itself (#13054).
- `secrets.on_write` now checks remote text again after those quote fences are removed, so a secret split across two fences is found.
- A local `edit_page` can no longer change a private fact row that sits below an end marker quoted inside the same facts table.
