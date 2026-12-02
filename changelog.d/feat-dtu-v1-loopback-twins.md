**Embedding rate-limit retries now honor standard HTTP Retry-After headers, and loopback digital twins for Google and embedding APIs are available for local end-to-end tests.**

### Fixed
- `embedBatchWithBackoff` and background embedding effects now honor RFC 7231 `Retry-After` response headers (delta-seconds and IMF-fixdate, RFC 850, and asctime HTTP dates) across error cause and AI SDK retry chains before falling back to OpenAI message text or the 60-second default.
- Credential-bearing Google OAuth and Workspace API requests now reject HTTP redirects instead of following them off-host.

### Added
- Added strict IP-literal loopback endpoint override helpers (`GBRAIN_GOOGLE_API_BASE_URL` restricted to `http://127.0.0.1` and `http://[::1]` with no userinfo, path, query, or fragment, and quarantined from cwd `.env` files in `src/core/env-trust.ts`) in `src/core/google/base-url.ts`.
- Added reusable loopback Google Workspace and OpenAI embedding HTTP digital twins with contract validation and headless end-to-end suites under `test/dtu/`.
