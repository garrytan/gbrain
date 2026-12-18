**Eliminated redundant database queries, embedding downloads, and serial round-trips in remote Postgres hooks and turn-context assembly.**

### Fixed
- Wrapped `resolve`, `turn_context`, and `context_pack` IPC handlers in `withRequestConfigSnapshot` in `src/mcp/resolve-ipc-binding.ts`, ran `readPressureGate` in parallel with `turnContextWithBrief`, and made `first-session.ts` CAS config writes live-read and write-through consistent under active request snapshots (#12266).
- Replaced `SELECT *` with explicit non-embedding column projection in `listFactsSince`, `listFactsKeyset`, and `listFactsBySession` in `src/core/engine-sql/facts.ts` while leaving `listFactsByEntity` intact (#12266).
- Combined the duplicate `session_context_state` reads into `getSessionContextStateWithManifest` and parallelized independent session-start section reads in `src/mcp/context-pack-handler.ts` while preserving pre-v132 fail-open, `progress.assembled` seeding, and timeout/degraded cursor gating (#12266).
- Deduplicated the double `resolveEntitiesToPointers` pass in `src/core/context/turn-context.ts` into one shared wide-pool resolution gated by `gateVolunteeredPointers`, and batched `overlaidBoundedRows` per resolution in `src/core/context/retrieval-reflex.ts` (#10681, #12266).
