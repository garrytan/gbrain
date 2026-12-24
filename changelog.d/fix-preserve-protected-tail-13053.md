---
bump: patch
important: data-loss
---

**A remote agent that reads a page and writes it back no longer deletes text its read left out.**

### Fixed
- Remote reads leave out private rows of a facts example quoted in code, a facts table too large for one read window, and everything after a facts or takes marker that has no partner (often one mentioned in code). Writing that partial text back used to delete the rest, world-visible facts included. `put_page`, `put_pages`, `capture`, `commit_page_upload` and `revert_version` now save a page only when the new text still holds what a read can leave out. Text sent back as it was read keeps what was left out. Any other write is refused with `invalid_params`, and the error points to `edit_page` and `append_page`, which keep the rest of the page. The brain owner's remote writes follow the same rule. Sync is unchanged, so a synced file can still drop text its author removed (#13053).
- `edit_page` can now change the text above a facts marker that is only mentioned in code. It used to refuse every edit of such a page.
- A local `edit_page` can no longer change a private fact row that sits below an end marker quoted inside the same facts table.
- On a page stored in segments, `edit_page` now refuses an edit that would turn a quoted facts example with private rows into live facts, or a live takes fence into an example. Smaller pages already refused most of these.
- Write checks also run in the same order on every route for queued writes. Together with the fix for #13054 this closes a privacy gap of medium severity for brains shared with remote connections that have limited access. No page text was exposed through it. Upgrade to this release to get both fixes.
- Known limit: a facts or takes table that a page quotes as an example can still become a real one, and a real one an example, when a write adds or removes a code fence without its partner. No text is lost, and a row stored this way can be removed.
- Known limit, as before: when the brain owner's own agent reads a page with `view: "read"` and saves that text back, a line typed inside the page's facts table is dropped, because it looks the same as the owner cleaning up the table. Reading with `view: "markdown"` shows the line and keeps it.
