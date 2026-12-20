---
bump: patch
---

**Wire fail-closed delegated PGLite IPC live episode capture with owner grant-ceiling enforcement, per-task async-context isolation, and post-COMMIT policy reconciliation.**

### Added
- Wire fail-closed live episode capture into delegated local PGLite IPC (`src/core/persistence/provider.ts`) restricted strictly to unrestricted owner-ceiling `local_cli` grants (`sourceIds: ['*']`, unrestricted operations and slug prefixes, `read`+`write` scopes, non-remote, live config verification).
- Isolate every queued background episode hook task from caller `AsyncLocalStorage` contexts (caller visibility, remote-caller flag, verified local writer registration, delegated agent marker, request config snapshot, abort signal, and read deadline).

### Fixed
- Make personal-default retention policy reconciliation (`reconcilePersonalDefaultPolicyRetention`) strictly post-COMMIT under cross-process lock with SHA-256 tamper verification and automatic crash self-healing if a process exits between DB `COMMIT` and policy file swap.
- Release dropped turn dedup keys on `drainPersonalEpisodeHooks(..., 'disconnect')` timeouts and validate per-turn UTC timestamps in `recordLiveArchiveVoiceEpisodes` so a single out-of-range timestamp cannot drop valid voice turns in the same batch.
