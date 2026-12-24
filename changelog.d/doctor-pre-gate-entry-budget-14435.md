**`gbrain doctor` now gives every ordinary check the per-entry budget, including the checks that run before the connection lane.**

### Fixed
- `doctor.entry_budget_ms` (default 15000 ms) was read only after the connection gate, so the checks before it ran with the pre-connection reserve as their only limit and one slow entry (the extraction group) could spend half the run's budget and leave the checks after it unfinished. The configured budget now applies to those entries too; the pre-connection reserve and the connection lane are unchanged.

<!-- behavior-change: doctor_entry_budget_before_connection_14435 -->
