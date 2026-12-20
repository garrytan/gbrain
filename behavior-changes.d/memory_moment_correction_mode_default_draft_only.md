---
kind: default
---

Scoped owner corrections now default memory_moment.correction_mode to draft_only for eligible personal brains on both fresh and upgraded installs. When no scoped corrections exist, pre-tool checks stay silent no-ops; shared or non-personal brains and shared, group, or unverified rooms continue to fail closed silently. When policy.enforcement is enforced, mapped send tool calls in gbrain hook pre-tool monotonically narrow to ask or deny (side_effects: none). Opt out at any time with gbrain config set memory_moment.correction_mode off or GBRAIN_MEMORY_MOMENT_CORRECTION_MODE=off.
