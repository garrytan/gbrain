---
surface: config-key
name: search.entity_anchoring
replacement: normal search finds the page of a named person or company
owner: garrytan
remove_after: 2027-01-19
---
search.entity_anchoring puts the page of a named person or company, and the newest pages about it, first when a question asks about now. It is off by default, added almost nothing to normal search in a retest in December 2026, and will be removed after 2027-01-19. If you switched it on, it works until then; clear it with gbrain config unset search.entity_anchoring.
