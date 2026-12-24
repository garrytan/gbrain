---
bump: patch
---

**A takes table or private facts that a page quotes as an example stay an example, whatever code fence a remote write adds.**

### Fixed
- One code fence without a partner changes how the tables above and below it are read. `append_page`, `add_timeline_entry`, `put_page`, `capture` and uploads could turn a quoted takes table, or a quoted facts table with private rows, into a live one that way and store the example rows, and an append could turn a live one into an example. On large pages `edit_page` missed some of these. Remote writes now refuse this on pages of any size, and nothing is written. The error says to give each code fence its own closing fence. `revert_version` still brings back the version it is asked for.
- A quoted facts table with only public rows can still become live this way, because GBrain reads the page as it is written. Closing the code block now always takes the example rows out of the active facts again. That save used to be refused with `quoted_fence_rows`, so the rows stayed. No text is lost, and the rows come back if the table leaves the code block.

<!-- behavior-change: quoted_tables_stay_quoted_gst7254 -->
