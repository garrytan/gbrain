---
important: security
---
**Hardens OpenClaw strictOwnerScope against wildcard subagent bypasses and hardens skills.load.extraDirs parsing.**

### Fixed
- Wildcard entries in `ownerSessionPatterns` (such as `agent:main:subagent:*` or `agent:main:*`) no longer satisfy per-session owner attestation under `strictOwnerScope: true`, so subagents without verified owner parent lineage now fail closed with `strict_subagent_missing_lineage` unless matched by an exact non-wildcard session key or host attestation (GST-5998).
- Under `strictOwnerScope: true`, catch-all wildcards like `agent:main:*` no longer bypass strict scoping for cron or 3-segment local named sessions, while explicit cron patterns (such as `agent:main:cron:*` or `agent:main:cron:owner-*`) continue to allow trusted owner crons and exclude untrusted ones without breaking default non-strict compatibility (GST-5998).
- Hardened `openclawExtraDirs()` in `gbrain setup openclaw` to safely parse `skills.load.extraDirs` from `openclaw.json` with cross-platform tilde expansion, canonical last-listed-wins deduplication, boundary and control-character checks, and graceful fallback on missing, malformed, or unreadable config files (GST-5897).
