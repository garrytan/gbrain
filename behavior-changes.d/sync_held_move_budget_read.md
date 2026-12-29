---
kind: fix
---
After a sync applies a folder rule, the move of the held facts reads `persistence.sync_preparation_ms` to learn its budget, under a 2 s bound now, and the budget counts from the start of the move. A budget row that cannot be read in that time ends the move at its preparation deadline instead of holding the sync; the next maintenance cycle moves the held rows.
