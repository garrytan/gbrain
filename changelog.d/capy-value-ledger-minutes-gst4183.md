**The action ledger now adds up the minutes your agents saved, keeping the ones you confirmed apart from the agents' estimates, and agents can read an action back after a lost response.**

### Added
- `gbrain ledger` and the `ledger` tool total minutes saved as confirmed by you and estimated, each action counted at most 480 minutes, and lead with one "Time saved" line. `gbrain ledger confirm <action_id> --minutes <n>` confirms the minutes when `<n>` is the number the action records.
- `get_action` (on the starter tool list) reads one action by `action_id` or by the `request_id` the agent sent, so an agent whose response was lost checks instead of acting twice. `ledger_entries` lists the actions you can read, filtered and paged, and each entry says who can read it. `gbrain ledger get` and `gbrain ledger entries` do the same in your terminal.

<!-- behavior-change: ledger_minutes_totals_gst4183 -->
