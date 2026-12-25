---
surface: config-key
name: line_grammar.enabled
replacement: explicit links via gbrain add-link or ## Links tables
owner: garrytan
remove_after: 2027-01-12
---
line_grammar.enabled opted into typed line-grammar extraction, which failed held-out testing and will be removed after 2027-01-12. Existing links stay; use gbrain add-link or ## Links tables instead, and unset the key with gbrain config unset line_grammar.enabled.
