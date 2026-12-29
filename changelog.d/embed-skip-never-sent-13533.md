---
important: security
---
**The text of a page you marked `embed_skip` is no longer sent to your embedding provider by a repair, a reindex or an edit, nor are its facts and takes.**

### Fixed

- `gbrain repair safe-chunks --apply` sent the text of a page marked `embed_skip` to the embedding provider, and `gbrain reindex --markdown` did the same on a brain with managed writes. Both now rebuild the page for keyword search and leave its text on your machine. (#13533)
- Facts and takes from a page you marked were sent as short separate texts by fact extraction, `gbrain embed --stale`, `gbrain takes embed` and `gbrain remember`. They now stay on your machine, also when you add the marker after they were saved. Facts and takes of a page gbrain itself marked for its size are still embedded. (#13533)
- Editing a page you marked with `put_page`, `edit_page` or `remember` removed the marker, and its text was sent on the next embedding run. The marker now stays. To remove it, delete the line in the page's file and sync, or import the page again without it. (#13533)
- A changed code or image file whose page is marked is imported without sending it, and the image page keeps its marker. (#13533)
- `gbrain reindex --multimodal` sent the text of marked and deleted pages. It now leaves them out. (#13533)
- An empty `embed_skip:` line now marks the page everywhere. Before, some commands treated it as no marker and sent the page. (#13533)

Pages that gbrain writes from a marked page, such as dream pages, don't take the marker over: mark them too if their text should stay on your machine. Text that was already sent can't be taken back.
