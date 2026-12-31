---
kind: default
---
The gbrain plugin for Claude Code and Codex (and its gbrain-coding and gbrain-daily variants) now also runs GBrain's start hook, so a new session begins with what GBrain has ready: core memory, what you worked on last and what needs you. Before, only gbrain setup added it. An installed Claude Code plugin gets it when it updates: run claude plugin marketplace update gbrain, then claude plugin update gbrain@gbrain (or gbrain-coding@gbrain or gbrain-daily@gbrain), and start a new session. Codex asks you to trust it once in /hooks. If gbrain setup or gbrain bootstrap already added a start hook, only that one answers. To turn it off, run gbrain setup claude-code --no-hooks (or gbrain setup codex --no-hooks), or set GBRAIN_HOOKS=0.
