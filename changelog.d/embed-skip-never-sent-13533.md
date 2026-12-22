---
important: security
---
**Pages marked `embed_skip` are no longer sent to your embedding provider by repairs and queued reindex jobs.**

### Fixed

- `gbrain repair safe-chunks --apply` sent the text of a page marked `embed_skip` to the embedding provider, and `gbrain reindex --markdown` did the same on a brain with managed writes. Both now rebuild the page for keyword search and leave its text on your machine. (#13533)
- A contextual reindex job sends nothing for a page that was marked `embed_skip` after the job was queued.
