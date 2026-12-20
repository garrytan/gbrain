<!-- public-surface: no-behavior-change: strictly additive Phase A continuity MCP tools (task_context, action_propose) with no changes to existing commands, flags, tools, or exit codes -->
**Add single transactional multi-harness continuity ledger, Cut C state machine, owner admin API, and Turn-1 push injection.**

### Added
- Add schema migration `v357-continuity-ledger.ts` (`tasks`, append-only `task_corrections`, and `action_intents` with partial unique `(owner_id, task_id, effect_slot)` across PGLite and PostgreSQL).
- Add single-transaction continuity admission store in `src/core/continuity/` wiring shipped `resolveCurrentRules` and `preActionCheckAdapter` revision digests directly into `action_claim_execute`, enforcing `Cut C` recovery (`claiming` to `uncertain_reconciling`), non-refreshing approval expiry checks, and `NC-1` through `NC-7` fail-closed invariants.
- Add proposal-only worker MCP operations `task_context` and `action_propose` with fail-closed `WORKER_APPROVAL_FORBIDDEN` guards blocking worker calls to owner-only continuity verbs.
- Add owner-only `/admin/api/v1/continuity/*` HTTP endpoints behind `requireAdmin`, shared `X-GBrain-CSRF` tokens, rate limiting, and RFC 9457 error responses.
- Add bounded 2048-byte Turn-1 continuity envelope push across OpenClaw, cold Hermes, Codex, and Claude Code seams.
- Add dual-engine PGLite and PostgreSQL 16 multi-harness integration suite in `test/integration/multi-harness/continuity-phase-a.test.ts` covering all four Slice 1 cells, Cuts A/B/C, `NC-1` through `NC-7`, and `setsid`/`SIGKILL` PGLite crash recovery.
