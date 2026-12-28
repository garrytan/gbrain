---
kind: action
---
Three more search settings are deprecated and will be removed on or after 2027-01-19: search.supersession_promote (also GBRAIN_SEARCH_SUPERSESSION_PROMOTE), search.entity_anchoring and search.qualified_aliases. They are off unless you switched them on, and normal search now finds almost every page they used to add. Until then they work as before, and gbrain names any you have on. Clear one with gbrain config unset <setting>. Search still ranks a replaced page lower and names the page that replaced it. No page or fact changes.
