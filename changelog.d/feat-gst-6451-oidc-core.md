**Added the isolated external OIDC configuration, JWT verification, SSRF-hardened discovery, and client-grant projection library.**

### Added
- Added opt-in external OIDC configuration validation, JWS/JWKS signature verification across RS/PS/ES/EdDSA algorithms, discovery and UserInfo caching, and typed mapped-client grant projection restricted to `read` and `write` scopes (inert until HTTP routing lands in the follow-up PR; Refs #11246, #11247, #10582, GST-6451; contributed by @comtihon).
- Lifted connect-time IP-pinned outbound transport into `src/core/net-guard.ts` with strict OIDC SSRF classification, streaming decompression caps, redirect refusal, and proxy bypass, and quarantined `GBRAIN_OIDC_CONFIG` from project `.env` files.
