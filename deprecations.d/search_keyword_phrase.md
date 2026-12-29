---
surface: config-key
name: search.keyword_phrase
replacement: gbrain search --exact
owner: garrytan
remove_after: 2027-01-19
---
search.keyword_phrase raises text that repeats the whole question word for word in keyword search. It is off by default, did not make search clearly better in a retest in December 2026, and will be removed after 2027-01-19. To find a passage word for word, use gbrain search --exact, or search_exact over MCP. If you switched it on, it works until then; clear it with gbrain config unset search.keyword_phrase.
