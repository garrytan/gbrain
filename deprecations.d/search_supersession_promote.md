---
surface: config-key
name: search.supersession_promote
replacement: search ranks a replaced page lower and names the page that replaced it
owner: garrytan
remove_after: 2027-01-19
---
search.supersession_promote moves the page that replaced an older one up to first place. It is off by default, added almost nothing to normal search in a retest in December 2026, and will be removed after 2027-01-19, together with its environment variable GBRAIN_SEARCH_SUPERSESSION_PROMOTE. Search still ranks a replaced page lower and names the page that replaced it. If you switched it on, it works until then; clear it with gbrain config unset search.supersession_promote.
