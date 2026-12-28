---
kind: breaking
deprecation: search_keyword_phrase
---
search.keyword_phrase is gone. Search no longer raises text that repeats the whole question word for word; to find a passage word for word, use gbrain search --exact, or search_exact over MCP. It was off unless you switched it on, and a retest in December 2026 showed that it did not make search clearly better. If you still have it on, search works without it and gbrain says so once; clear it with gbrain config unset search.keyword_phrase. No page or fact changes.
