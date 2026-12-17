**Added durable Level 1 scoped grant management, `gbrain_l1_` secret scanning, atomic tamper-evident hash-chained audit receipts, and cookie CSRF protection on opt-in `/admin/grants` endpoints.**

### Added
- Added a durable hardened SQLite Level 1 grant store (`RelayStore`) with monotonic token revocation, rotation replay protection, bounded pagination, and fail-closed iterative `gbrain_l1_` token scanning in `src/mcp/relay-store.ts`, `src/mcp/relay-store-schema.ts`, and `src/mcp/relay-store-types.ts` (Refs GST-6802).
- Added opt-in `/admin/grants` HTTP endpoints in `src/commands/serve-http-relay-admin.ts` (returning `503 RELAY_UNAVAILABLE` when `relayStore` is not configured) with dedicated `GBRAIN_ADMIN_TOKEN` isolation from `/mcp` and OAuth endpoints, live source eligibility checks, same-origin CSRF enforcement on cookie-authenticated mutations, `Content-Type` validation, parameterized route audit logging, and dynamic 256 KiB response trimming.
- Added atomic `BEGIN IMMEDIATE` per-stream SHA-256 hash chaining with unique stream sequence enforcement, optional HMAC-SHA256 signing, chain verification, UTF-16 surrogate normalization, foreign-database and symlink refusal, and fail-closed tip/dedup error propagation in `src/mcp/audit-receipts.ts`.

### Fixed
- Added the `l1_` token prefix to `src/core/secret-scan.ts` and `src/relay-session/sanitize.ts` so repo-wide secret scanners and relay sanitizers detect and block `gbrain_l1_` credentials, and added `GBRAIN_ADMIN_TOKEN` to `CWD_DOTENV_PROTECTED_KEYS` in `src/core/env-trust.ts`.
