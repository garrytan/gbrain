---
kind: breaking
deprecation: search_alias_token_hop
---
search.alias_token_hop is gone. One word of a longer question no longer moves the page it is an alias of to the front; a question that is only the alias still finds it. It was off unless you switched it on, and a retest in December 2026 showed that it did not make search clearly better. If you still have it on, search works without it and gbrain says so once; clear it with gbrain config unset search.alias_token_hop. No page or fact changes.
