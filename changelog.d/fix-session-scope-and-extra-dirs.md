---
important: security
---
<!-- behavior-change: openclaw_strict_wildcard_attestation_gst5998 -->
**Hardens OpenClaw strictOwnerScope against wildcard attestation bypasses and malformed empty-agent keys, and hardens skills.load.extraDirs resolution.**

### Fixed
- Wildcard entries in `ownerSessionPatterns` (such as `agent:main:subagent:*` or `agent:main:*`) no longer satisfy per-session owner attestation under `strictOwnerScope: true` for subagents without verified owner parent lineage, direct DMs, conversation threads, 3-segment local named sessions, or unrecognized keys, so those sessions and any subagent spawned from them now fail closed unless matched by an exact non-wildcard session key or host attestation (GST-5998).
- Malformed keys with empty agent segments such as `agent::main` or `agent: :main` no longer classify as owner `main` sessions, and explicit cron patterns under `strictOwnerScope: true` (such as `agent:main:cron:*` or `agent:main:cron:owner-*`) admit trusted owner crons while excluding untrusted ones and catch-all globs like `agent:main:*` without breaking non-strict defaults (GST-5998).
- Hardened `openclawExtraDirs()`, `openclawSkillRoots()`, and `syncOpenclawSkillPlugin()` to parse `skills.load.extraDirs` from `openclaw.json` with cross-platform tilde expansion, canonical last-listed-wins deduplication, final-admission filesystem-root rejection, separation of config-owned extras from cached host-discovered roots so removed extras drop cleanly offline, and structured failure preserving prior policy when `openclaw.json` is unreadable (GST-5897).
