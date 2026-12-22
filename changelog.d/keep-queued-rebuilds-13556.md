**A queued rebuild of a page's search text now happens even when something else updates the page first (#13556).**

### Fixed
- When gbrain queues a rebuild of a page's search text and the page itself stays the same, any later update of that page used to remove the rebuild from the queue. The page then kept its old search text. The rebuild now stays queued until it is done, and search keeps answering from the text the page has.
- A rebuild or an import that was already running no longer cancels a rebuild that was queued while it ran.
- Pages that lost a rebuild in an earlier version get it back on their own. The gbrain process that handles writes looks for them in small steps, and so do the dream cycle and `gbrain projections drain`. This makes no provider calls. Passages whose text changed get their new embedding in your normal embed run.
- A sync or import of an unchanged file whose rebuild is waiting now rebuilds only the search text, and keeps the embeddings of passages that stay the same.

Very large pages that are stored in segments are not covered yet.
