---
surface: config-key
name: decide.slots.answerable.*
replacement: none
owner: garrytan
remove_after: 2027-01-12
---
System One's abstention (`gbrain decide enable answerable`) will be removed, with every setting under `decide.slots.answerable`. It is off unless you switched it on, so nothing changes if you never did. `think` answers from what it found, and `query` stops reporting `meta.answerability`, as when this is off. Until it is removed it works as before and prints a warning; afterwards a saved setting does nothing. No page or fact changes.
