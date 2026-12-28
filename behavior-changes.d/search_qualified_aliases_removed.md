---
kind: breaking
deprecation: search_qualified_aliases
---
search.qualified_aliases is gone. A phrase of several words inside a longer question no longer moves the page it is an alias of to the front; a question that is only the alias still finds it. Search results no longer carry qualified_alias_hit. It was off unless you switched it on, and a retest in December 2026 showed that it did not make search clearly better. If you still have it on, search works without it and gbrain says so once; clear it with gbrain config unset search.qualified_aliases. No page or fact changes.
