<!-- public-surface: no-behavior-change: opt-in ecosystem driver configuration and worker flags; existing v1 and v2 relay commands, flags, and default driver discovery unchanged -->
**Add Agent Relay v2 ecosystem drivers for OpenCode V2, Hermes Gateway, and OpenClaw Gateway v4 behind a hardened IP-pinned transport.**

### Added
- Add a shared zero-dependency HTTP, SSE, and WebSocket gateway transport (`src/relay-session/drivers/gateway-transport.ts`) routed through `net-guard-v2` with connect-time IP pinning, loopback and tailnet posture checks, redirect refusal, and 10 new `GBRAIN_RELAY_V2_*` protected environment keys in `src/core/env-trust.ts`.
- Add the `opencode-v2` driver with `GET /api/info` V2 version verification that rejects V1 endpoints, HTTP Basic Auth support, SSE streaming with 16 KiB hold-back redaction, `/interrupt?resume=true` and `?resume=false` steering and interruption, sanitized diff snapshots, and honest ACP approval fallback.
- Add the `hermes-gateway` driver over JSON-RPC `hermes-gateway-v1` with idempotent `session.create`, clean-environment `hermes attach` ticket bootstrap, form-only elicitation that declines URL-mode requests, and once-only domain-separated JCS approval resolution.
- Add the `openclaw-gateway` driver over Gateway WebSocket v4 with `connect.challenge` Ed25519 device signing, strict non-v4 refusal, 64 KiB UTF-8 codepoint-safe `chat.message.get` hydration, internal envelope stripping, proven mid-turn `chat.steerNow`, ambiguous disconnect reconciliation, and once-only approval resolution.
- Wire all three opt-in drivers into `RelayV2DriverRegistry`, mode-0600 `worker-v2.config.json`, and `gbrain relay worker start|probe` CLI flags with a zero-network contract test suite (`test/relay-v2-ecosystem-drivers.test.ts`).
