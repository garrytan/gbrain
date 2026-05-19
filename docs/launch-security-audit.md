# Pre-launch security audit (2026-05-15)

Quick triage of the live surface before tomorrow's launch. Each finding has a severity, an evidence pointer, and a disposition. Things landed in commits noted below; things deferred have an explicit reason.

## ✅ Resolved this pass

### Inference proxy egress sanitization
- `lib/gbrain_web/plugs/inference_proxy.ex` strips `authorization` / `x-api-key` / `proxy-authorization` from upstream responses (line 56), runs response bodies through `GBrain.Secrets.redact/1` (line 369/465), and redacts upstream-error log messages (line 543). The provider key never leaves the mothership.
- Tenant env allowlist (`GBrain.Machines.@tenant_env_allowlist`) is enforced at `validate_tenant_env!/1` with loud-fail. Real Anthropic / Fly / Stripe / Cloak keys can't be stamped on a tenant container by accident.
- Per-tenant inference token (`gbi_h_...`) is the only "Anthropic key" inside a harness; the proxy swaps it for the real key on egress.

### Mothership → tenant JWT
- `GBrain.Harnesses.OpenClaw.JWT` pins HS256 (defends `alg:none` + RSA-as-HMAC footguns), TTL-bounds tokens at 60s, audience-binds to the harness, request-binds via a `req` claim of `"<METHOD> <PATH>"` so a captured GET token can't be replayed against a different path.

### Cross-tenant authorization
- Every harness-scoped LiveView (13 modules) calls `GBrainWeb.Workspace.HarnessAccess.authorize/2` on mount. The chat controller (POST create + DELETE) does the same. Returns `{:redirect, …}` for anonymous / wrong-org / missing-harness — no information leak (same redirect target either way).
- `Chats.get(harness, chat_id)` is scoped by `harness_id` — passing a chat id that belongs to another harness returns `nil`.
- `Integer.parse(harness_id)` requires `{n, ""}` — `"40abc"` won't sneak through.

### Ministry section
- `GBrainWeb.Ministry.Auth` 404s any user not on the `:admin_emails` allowlist (404, not 403, so the section's existence isn't part of the public surface). Both the HTTP pipeline `call/2` and the LV `on_mount/4` check on every entry — a session that loses operator status mid-flight can't keep clicking.

### Auth flow
- Google OAuth: server-side `state` generated, stored in session, compared on callback; mismatch redirects to /sign-in with a flash. `email_verified` is required from Google's payload. Throttled at 15 req/min/IP via `:auth_throttle`.
- Email magic-link: `Phoenix.Token`-signed payload carries email + a session-id binding so a link claimed in a different browser hits the `wrong_browser` path. Expiry baked into the token. CSRF on the POST confirm via Phoenix's `:protect_from_forgery`.

### Workspace error rendering
- Brain-browser surfaces (`/people`, `/lately`, `/timeline`, `/records`, `/notes`, etc.) used to inspect raw `{:error, reason}` tuples into the UI and skip Sentry capture. Replaced with `GBrainWeb.Workspace.LoadError.report/3` — logs `:error` (Sentry's logger handler picks it up), runs the reason through `Secrets.redact/1`, returns a fixed generic string for the UI.
- Schedule + ministry-skills LVs already had structured per-error copy but logged at `:warning`, below Sentry's `:error` threshold — fixed to use `LoadError.report` for the catch-all.

### Session cookies
- `lib/gbrain_web/endpoint.ex`: `same_site: "Lax"`, `http_only: true`, `secure: Mix.env() == :prod` (true on staging + production since both build with `MIX_ENV=prod`).

## ⚠️ Fixed in this commit

### Billing scope had no rate limit
- `/checkout/harness`, `/checkout/abilities/:id`, `/checkout/success`, `/billing/portal` all call Stripe's API on every hit. Previously piped through `:browser` only — unauthenticated attacker could DoS our Stripe rate budget (and our request workers) by hammering `?session_id=foo` at /checkout/success.
- Fix: routed through `:public_throttle` (60 req/min/IP). Stripe's own rate limits are the second layer; this is the first.

## 🟡 Known gaps — pre-existing, documented

### No Stripe webhook signature verification
- We don't have a webhook endpoint. Post-payment reconciliation happens via the success-URL redirect (`/checkout/success?session_id=...`), which is authorized by `client_reference_id` matching the current user. CLAUDE.md flags this as "Phase 2 polish."
- **Risk:** if a user pays but doesn't redirect back (closes the tab, network hiccup), the harness never gets provisioned. Stripe still charges them. The customer sees an unprovisioned org dashboard.
- **Mitigation:** the operator can manually trigger provisioning from ministry. Add a webhook in a follow-up PR — see CLAUDE.md.

### File upload to records — extension-based, not content-based
- `allow_upload(:files, accept: ~w(.md .markdown .txt), max_file_size: 5_000_000, max_entries: 10)`. Phoenix enforces these server-side. A malicious file renamed to `.md` would land — but contents render through Earmark with `escape: true` default, so `<script>` becomes text. Risk: an SVG renamed to .md and rendered as an image — but we don't render images from markdown blocks that way. Low risk.

### Inference proxy DoS by a single tenant
- A leaked tenant token lets the attacker exhaust the tenant's spend cap, but it's bounded by per-consumer caps + shutoff. No throttle on requests/sec — tenant can hammer Anthropic at full speed inside their cap. Out of scope for launch.

## Tomorrow's launch readiness

- Tenant ↔ mothership boundary: ✅
- Cross-tenant: ✅
- Auth: ✅
- Billing: ⚠️ no webhook, ✅ now throttled, ✅ session-id authorized
- Ministry allowlist: ✅
- Error reporting: ✅

If something fires in Sentry post-launch, the `[workspace/<surface>]` tag tells you which page; harness id is in the metadata.
