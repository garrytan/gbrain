**Hermes 1.x setup now succeeds without the newer timeout flag, and oversized MCP refusals keep one-time safety notices.**

### Fixed
- `gbrain setup hermes` now detects Hermes 1.x when `hermes mcp add` rejects `--connect-timeout`, retries without the flag, writes `connect_timeout` via `hermes config set` when the server name has no dot, and restores the prior entry on failure. Reported by @xqcyqvw7py-dot in #11759. Contributed by @RealAdhi in #11801.
- Oversized MCP tool refusals (`result_too_large`) now carry already-claimed one-time safety notices across stdio, HTTP, failed room fallbacks, and attested personal reads while keeping the response within the egress frame cap. Reported by @Masashi-Ono0611 in #11751. Contributed by @Masashi-Ono0611 in #11757.
