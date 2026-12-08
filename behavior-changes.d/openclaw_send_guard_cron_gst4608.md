---
kind: default
---
For OpenClaw agents that opt in to the send guard, list v2 now asks before mutating or firing OpenClaw cron jobs (add, update, remove, run, wake, or unknown actions; read-only status, list, and runs stay pass-through) once gbrain setup openclaw installs plugin code v14 and the gateway restarts. Listed tool names are now normalized across case, hyphens, underscores, whitespace, collision suffixes, and MCP server prefixes while keeping exact GBrain server calls exempt. Passing --send-guard-allow now requires an active --send-guard mode (ask or owner-direct), turning the guard off clears saved exemptions, and enabling the guard no longer inherits dormant exemptions saved before it was active. Guide at docs/guides/skill-resolver.md.
