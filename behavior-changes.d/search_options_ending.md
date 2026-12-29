---
kind: action
---
Three search settings are deprecated and will be removed on or after 2027-01-19: search.alias_token_hop, search.keyword_phrase and search.title_qualified. They are off unless you switched them on, and none of them made search clearly better in a retest in December 2026. Until then they work as before, and gbrain names any you have on. Clear one with gbrain config unset <setting>. To find a passage word for word, use gbrain search --exact, or search_exact over MCP. No page or fact changes.
