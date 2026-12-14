<!-- public-surface: no-behavior-change: additive read-only resolve_skills MCP tool and opt-in scoped capability middleware with no changes to existing commands, flags, tools, or defaults -->

**Added deny-by-default scoped MCP capability middleware, read-only BM25F `resolve_skills`, and LF-normalized citation receipts.**

### Added
- Added `src/mcp/scope-middleware.ts` to enforce header-only Bearer capability tokens with `Cache-Control` set to `no-store`, live revocation and expiry checks, exhaustive out-of-scope tool denial, zero-oracle `DENIED` responses, split read budgets, and UTF-8 body and result caps without changing unscoped caller behavior.
- Added read-only `resolve_skills` MCP operation gated by `mcp.publish_skills`, ranking authorized skills with BM25F over a bounded per-skill TF LRU cache keyed by `lock_sha256` and caller-only dynamic DF/IDF.
- Added `src/mcp/audit-receipts.ts` with LF-normalized `excerpt_sha256` digests, deterministic chunk-to-line mapping, citation receipt verification, and an async-batched `relay_audit` sink kept strictly unexposed to MCP.
