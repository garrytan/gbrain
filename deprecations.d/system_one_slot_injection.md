---
surface: config-key
name: decide.slots.injection.*
replacement: none
owner: garrytan
remove_after: 2027-01-12
---
System One's injection signal (`gbrain decide enable injection`) will be removed, with every setting under `decide.slots.injection`. It is off unless you switched it on, so nothing changes if you never did. Search results are no longer moved down or marked as `injection_suspected`, as when this is off. Until it is removed it works as before and prints a warning; afterwards a saved setting does nothing. No page or fact changes.
