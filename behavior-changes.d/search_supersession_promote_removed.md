---
kind: breaking
deprecation: search_supersession_promote
---
search.supersession_promote and its environment variable GBRAIN_SEARCH_SUPERSESSION_PROMOTE are gone. Search no longer moves the page that replaced an older one up to first place; it still ranks a replaced page lower and names the page that replaced it. Search results no longer carry supersession_promoted_from, supersession_tag or supersession_fork. It was off unless you switched it on, and a retest in December 2026 showed that it did not make search clearly better. If you still have it on, search works without it and gbrain says so once; clear it with gbrain config unset search.supersession_promote. No page or fact changes.
