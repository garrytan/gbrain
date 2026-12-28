---
kind: fix
---
A slow or failed read of `memory_moment.pre_action_check` or `memory_moment.rule_resolution` no longer silently disables the pre-action rule check. If either setting cannot be read before the hook's deadline, the check is treated as on and any incomplete check is reported through its existing degraded coverage failure; an explicitly read `false` still disables it.
