**A sync's held-fact move no longer waits past its preparation budget for the budget's own config row.**

### Fixed
- After a sync applies a folder rule, the move of the held facts reads `persistence.sync_preparation_ms` to learn its budget. That read had no time limit, so when every pooled connection was busy on a lock another session held (a `LOCK TABLE pages` in a test, a blocked writer in a brain), the move waited for a free connection as long as the lock or the server's `statement_timeout` lasted: a 1 s budget took 300 s. The row is now read under a 2 s bound, server-side and on the wait for a connection, and the budget counts from the start of the move. A row that cannot be read there ends the move as its preparation deadline, and the next maintenance cycle moves the held rows.

<!-- behavior-change: sync_held_move_budget_read -->
