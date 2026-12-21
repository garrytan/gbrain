**Wire continuity HTTP bridge endpoints for live multi-harness handoffs and make Hermes Turn-1 continuity hooks default-ON.**

### Added
- Added `POST /admin/api/v1/continuity/action_propose` and `GET /admin/api/v1/continuity/worker_context` under `requireAdmin` with byte-identical silent wire envelopes on unauthorized or out-of-scope reads.
- Added a dedicated session-keyed continuity rate limiter (`600/min`) in `serve-http-admin-limits.ts` so multi-harness control-plane traffic never throttles or starves OAuth connection endpoints.

### Fixed
- Aligned `computeAudienceSha256` with the canonical comma-joined sorted audience specification so `effect_slot` digests match across HTTP bridge consumers.
- Honored optional `approval_expires_at` clamping and past-expiry rejection (`410 APPROVAL_EXPIRED`) on `approveAction`.
- Enabled the continuity-aware Hermes `pre_llm_call` Turn-1 hook by default in `gbrain setup hermes` on both fresh and upgraded installs without requiring manual flags.
