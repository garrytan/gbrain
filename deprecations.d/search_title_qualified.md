---
surface: config-key
name: search.title_qualified
replacement: a question about the title still finds its page
owner: garrytan
remove_after: 2027-01-19
---
search.title_qualified raises a person or company whose name is part of a longer question. It is off by default, did not make search clearly better in a retest in December 2026, and will be removed after 2027-01-19. A question about the title still finds the page. If you switched it on, it works until then; clear it with gbrain config unset search.title_qualified.
