**Added the read-only 4-tool scoped MCP capability middleware, grant store, server-side retrieval audit receipts, and HTTP pre-auth transport wiring.**

### Added
- Added strict Level 1 read-only scoped MCP capability enforcement restricted exclusively to `search`, `query`, `get_page`, and `fetch` with a fixed 5-step zero-oracle authorization pipeline, pre-budget surface confinement, live DB visibility checks, and pre-dispatch `expected_sha256` and `expected_revision` drift guards in `src/mcp/scope-middleware.ts` and `src/mcp/scope-db-targets.ts` (Refs GST-6802).
- Added monotonic grant revocation, token-rotation eviction, and exact token-scoped attempt budgets in `src/mcp/scope-grant-store.ts`.
- Added unexposed server-side retrieval audit receipts bound to `run_id`, `assignment_id`, `question_id`, and `worker_id` with NDJSON and SQLite writers in `src/mcp/audit-receipts.ts`.
- Wired opt-in header-only scoped bearer pre-auth, bounded chunked stream body caps, fail-closed timeout guards, and shared attempt budgets onto `POST /mcp` in `src/commands/serve-http.ts`, `src/commands/serve-http-mcp.ts`, and `src/mcp/dispatch.ts`.
