---
kind: action
---
A Hermes per-turn hook written by gbrain setup hermes on 0.60.877.0 or later looks for bun on Hermes's PATH, and Hermes's gateway service has no ~/.bun/bin there, so every turn lost the brain-first rule and the active task without a visible error. If you use Hermes, run gbrain setup hermes --instructions-only once (with --name if Hermes knows gbrain's MCP server by another name): it rewrites the hook and moves its approval. The rule then reaches every turn. The active task is added to turns typed in Hermes's own terminal on a brain that serves one person; turns from chat apps get the rule alone. gbrain doctor now runs that hook once and warns (turn_hook_not_loaded) when it fails or was written by those versions, where it used to report it as wired.
