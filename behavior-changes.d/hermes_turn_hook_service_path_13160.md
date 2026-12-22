---
kind: action
---
If you use Hermes, run gbrain setup hermes --instructions-only once. Upgrading alone does not change a Hermes hook that is already installed. The per-turn hook gbrain setup hermes wrote on 0.60.877.0 or later looks for bun on Hermes's PATH, and Hermes's gateway service has no ~/.bun/bin there, so every turn lost the brain-first rule without a visible error. The new hook prints the rule with /bin/echo and needs no bun. It no longer adds the active task, so Hermes started from a terminal with bun on its PATH loses the task from each turn until a later release brings it back. gbrain doctor now runs the hook once and warns (turn_hook_not_loaded) when it fails or was written by those versions, where it used to report it as wired.
