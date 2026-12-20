**Isolate daily ledger clocks and table state across fence-repair budget cap tests.**

### Fixed
- Clear `budget_reservations` and `budget_ledger` between tests and pin each fence-repair daily ledger test to a distinct past UTC date so wall-clock UTC dates never collide with fixed test dates.
