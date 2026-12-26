---
kind: fix
---
A remote write is now refused when a code fence without a partner in it would turn a takes table, or a facts table with private rows, that the page quotes as an example into a live one, or a live one into an example. This covers append_page, add_timeline_entry, edit_page, put_page, capture and uploads, on small and large pages. Give each code fence its own closing fence and send the write again. A facts table with only public rows is still read as the page is written: inside a code block it is an example, outside it is live. Putting such a table inside a code block used to be refused when its rows were stored (quoted_fence_rows); it is now saved, and its rows stop being active facts until the table is outside code again.
