---
surface: config-key
name: memory_moment.pre_action_check
replacement: task ledger and default-on correction mode (direct calls stay)
owner: garrytan
remove_after: 2027-01-12
---
memory_moment.pre_action_check gated an unwired pre-action hook registration and will be removed after 2027-01-12. The task ledger and correction mode keep calling the underlying pre-action check directly; unset the key with gbrain config unset memory_moment.pre_action_check if you set it.
