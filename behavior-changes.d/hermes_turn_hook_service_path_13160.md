---
kind: action
---
A Hermes per-turn hook written by gbrain setup hermes on 0.60.877.0 or later looks for bun on Hermes's PATH, and Hermes's gateway service has no ~/.bun/bin there, so every turn lost the brain-first rule and the active task without a visible error. If you use Hermes, run gbrain setup hermes --instructions-only once: it rewrites the hook to start bun by its absolute path and moves its approval. gbrain doctor now runs that hook once and warns (turn_hook_not_loaded) when it fails, where it used to report it as wired.
