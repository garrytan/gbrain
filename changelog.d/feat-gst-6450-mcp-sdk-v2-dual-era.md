**Migrated GBrain MCP transports and clients from SDK v1 to the split v2 packages serving both protocol versions 2025-11-25 and 2026-07-28.**

### Changed
- Replaced `@modelcontextprotocol/sdk` with the Apache-2.0 split SDK v2 packages (`@modelcontextprotocol/core`, `@modelcontextprotocol/server`, `@modelcontextprotocol/server-legacy`, `@modelcontextprotocol/client`, and `@modelcontextprotocol/node`) across stdio, HTTP, status-only HTTP, thin-client, and bridge paths.
- Upgraded `gbrain serve` stdio and HTTP endpoints to serve both `2025-11-25` (`initialize`) and `2026-07-28` (`server/discover` and per-request envelopes) with dynamic instructions, preserved EOF drain and teardown behavior, streaming request body caps, and `/mcp` CORS headers for `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name`.
- Emitted the RFC 9207 `iss` query parameter on OAuth authorization approve and deny redirects to match the advertised authorization server issuer metadata.
- Updated thin-client and remote-bridge error classification and cancellation to use SDK v2 `SdkError`, `SdkHttpError`, and two-argument `callTool` abort signals without pulling MCP SDK modules into CLI cold-start paths.
