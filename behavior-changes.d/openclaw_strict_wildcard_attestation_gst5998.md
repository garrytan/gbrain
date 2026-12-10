---
kind: breaking
exception: security
---
Under strictOwnerScope true in the OpenClaw gbrain-context-engine plugin, wildcard entries in ownerSessionPatterns (such as agent:main:subagent:* or agent:main:*) no longer satisfy per-session owner attestation for subagents without verified owner parent lineage, direct DMs, conversation threads, 3-segment local named sessions, unrecognized keys, or catch-all cron matches, and malformed empty-agent keys like agent::main fail closed. Subagents under strictOwnerScope true must carry verified owner parent lineage, host attestation (senderIsOwner true), or an exact non-wildcard session key; owner crons under strictOwnerScope true require host attestation or an explicit cron-scoped pattern such as agent:main:cron:* or agent:main:cron:owner-*. Non-strict setups (strictOwnerScope false, the default) are unchanged.
