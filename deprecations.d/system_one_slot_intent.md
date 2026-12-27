---
surface: config-key
name: decide.slots.intent.*
replacement: none
owner: garrytan
remove_after: 2027-01-12
---
System One's query routing (`gbrain decide enable intent`) will be removed, with every setting under `decide.slots.intent`. It is off unless you switched it on, so nothing changes if you never did. GBrain keeps recognising what kind of question a search is with its own rules, as it does when this is off. Until it is removed it works as before and prints a warning; afterwards a saved setting does nothing. No page or fact changes.
