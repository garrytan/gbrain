---
kind: default
---
The OpenClaw gbrain-context-engine plugin now enforces a fail-closed session and room privacy gate across assemble, compact, before_prompt_build, and before_model_request. Shared groups, channels, relays, webhooks, non-owner senders, and unverified direct messages no longer receive owner-brain context injection or owner-corpus compaction spooling, while per-session Context Folding and unfold(id) remain active and isolated. By default only main, agent:main:main, and owner agent subagent or cron sessions access the owner brain; configure ownerAgentIds or ownerSessionPatterns under plugins.entries.gbrain-context-engine.config to allow additional owner agents or verified owner direct messages.
