---
surface: config-key
name: search.qualified_aliases
replacement: a question that is only the alias still finds its page
owner: garrytan
remove_after: 2027-01-19
---
search.qualified_aliases puts a page first when a phrase inside a longer question is its alias. It is off by default, added almost nothing to normal search in a retest in December 2026, and will be removed after 2027-01-19. A question that is only the alias still finds the page. If you switched it on, it works until then; clear it with gbrain config unset search.qualified_aliases.
