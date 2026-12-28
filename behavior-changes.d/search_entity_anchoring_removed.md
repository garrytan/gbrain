---
kind: breaking
deprecation: search_entity_anchoring
---
search.entity_anchoring is gone. Search no longer moves the page of a named person or company, and the newest pages about it, to the front when a question asks about now; normal search still finds those pages. Search results no longer carry entity_anchored. It was off unless you switched it on, and a retest in December 2026 showed that it did not make search clearly better. If you still have it on, search works without it and gbrain says so once; clear it with gbrain config unset search.entity_anchoring. No page or fact changes.
