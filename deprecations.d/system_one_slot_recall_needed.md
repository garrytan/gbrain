---
surface: config-key
name: decide.slots.recall_needed.*
replacement: none
owner: garrytan
remove_after: 2027-01-12
---
System One's know-to-ask (`gbrain decide enable recall_needed`) will be removed, with every setting under `decide.slots.recall_needed`. It is off unless you switched it on, so nothing changes if you never did. GBrain keeps adding context to a prompt with its own rules, and your agent decides when else to search, as when this is off. Until it is removed it works as before and prints a warning; afterwards a saved setting does nothing. No page or fact changes.
