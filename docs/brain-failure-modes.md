# Brain failure modes

A running Brain (`GBrain.Memory`) is the integration point for: a
Phoenix mothership, a Fly Machine (or Docker container in dev), a
volume of state on disk, an OAuth `client_credentials` pairing, a
mothership MCP proxy, the upstream gbrain HTTP/MCP server, a
health monitor, an activity bus, a billing subscription, and an
image published from CI. Most of those can fail independently.
This doc is the inventory.

This is the **Brain twin** of
[`docs/harness-failure-modes.md`](harness-failure-modes.md). Same
template, different runtime. Cross-link entries when a failure shape
can occur on both sides.

## What this doc is

Every distinct failure shape we've seen on the Brain side — the
symptom, the layer that produced it, the evidence that makes it
legible, and the fix.

## What this doc is not

- A changelog. Bug fixes go in commits + PRs.
- A bug tracker. Open issues go in GitHub.
- A runbook for one-off recovery — that's
  [`docs/runbooks/runtime-image.md`](runbooks/runtime-image.md)
  (image invariants) and [`docs/brain-debug.md`](brain-debug.md)
  (per-brain debug tooling).

## How to read an entry

- **Symptom** — what an operator (or user) sees. The headline.
- **Layer** — which abstraction owns this failure: `compute`
  (Docker/Fly), `pairing` (`Memories.Pairing`), `proxy`
  (`MemoryProxy` + `CacheBodyReader`), `mcp` (the JSONRPC wire),
  `runtime` (the gbrain image), `web` (LiveView/UI),
  `network`, `billing`, `db`.
- **Evidence** — what to check to confirm: what
  `mix gbrain.brain.info BRAIN=<id>` shows, what `mix
  gbrain.brain.tail` shows, which logs to grep, which DB columns
  to inspect.
- **Cause** — the actual root cause, not the proximate one.
- **Fix** — recovery action.
- **Legibility** — how well the current abstraction surfaces this:
  - ✅ — failure is named, evidence flows automatically to logs/UI,
    fix is obvious from the surfaced state.
  - ⚠️ — partially surfaced; you can find it with the right query
    but it doesn't jump out.
  - ❌ — invisible until you reproduce it locally; the abstraction
    is eating the diagnostic.

❌ entries are the design backlog.

## How to add an entry

When you hit a new failure shape — production incident, staging
weirdness, dev confusion that took >15 min to diagnose — **add an
entry before closing the work**. The hunt you just did *is* the
entry.

---

## Provisioning

(initial Brain bring-up: volume → machine → start → pair)

*No entries yet. Populated when something breaks during the Phase 1
walkthrough on staging.*

---

## Pairing

(`Memories.Pairing` — mothership consumes the upstream gbrain
bootstrap-token → magic-link → cookie → `register-client` flow,
persists `internal_client_id` + `internal_client_secret_enc` on the
Memory row.)

*No entries yet.*

---

## Proxy

(`GBrainWeb.Plugs.MemoryProxy` at `/brains/:id/mcp` — validates
bearer token from `memory_external_clients`, exchanges for an
internal OAuth access token, forwards raw body to the brain
runtime's `/mcp`.)

### Plug.Static InvalidPathError on slugs containing `/`

- **Layer:** web / proxy-adjacent (notes-page render after MCP write)
- **Evidence:** full-page navigation to
  `/workspace/brains/:id/notes/inbox%2F<slug>` raises
  `Plug.Static.InvalidPathError`. LiveView in-place patches don't
  trigger it; only a fresh HTTP request (refresh, direct URL load,
  socket reconnect that falls through to HTTP).
- **Cause:** Plug.Static's path-traversal guard rejects `%2F` in
  any path segment when `raise_on_missing_only: true` (dev). The
  route used a single `:slug` param, forcing brain slugs like
  `inbox/foo` to be URL-encoded.
- **Fix:** route is now `/notes/*slug` (wildcard segment).
  `handle_params/3` joins segments with `Path.join/1`; `~p` sites
  interpolate `Path.split(slug)` so Phoenix encodes each segment
  individually. Shipped in `c991607`.
- **Legibility:** ✅ now — clean URLs (`/notes/inbox/foo`), no
  encoded slashes, no Plug.Static collision. Documented as a
  pattern for any other path-like param routes we add.

### Body decode/re-encode loss (memory proxy)

- **Layer:** proxy
- **Evidence:** byte-for-byte comparison of the body the mothership
  forwards vs. what the client sent shows whitespace + key-order
  drift. Not user-visible today because the brain MCP endpoint
  doesn't HMAC the body, but breaks any future signed-payload
  scheme.
- **Cause:** `Plug.Parsers` ran before the proxy, populating
  `conn.body_params`; the proxy re-serialized that map with `Jason.encode/1`
  before forwarding. Same anti-pattern we already removed from
  `inference_proxy`.
- **Fix:** `CacheBodyReader` now snapshots raw bytes for
  `/brains/:id/mcp` (alongside `/inference/*`); the proxy reads
  them with `read_raw_body/1` and forwards verbatim. Shipped in
  `0adc8de`.
- **Legibility:** ✅ — single source of truth for "which routes
  forward bytes raw" lives in `CacheBodyReader.cached?/1`.

---

## MCP

(JSONRPC over HTTP — `initialize`, `tools/list`, `tools/call`,
sampling, etc. Spec: <https://modelcontextprotocol.io>.)

### Openclaw can't consume our `/brains/:id/mcp` proxy directly

- **Layer:** mcp / proxy
- **Symptom:** in a harness, register the hosted brain via
  `openclaw mcp set gbrain-hosted '{"url":"https://.../brains/N/mcp","headers":{...}}'`,
  then ask the agent to use it. The agent appears to "have tools"
  but every call returns a plausibly-shaped error (the agent
  *hallucinates* the tool list — there are no real tools because
  the connection didn't establish).
- **Evidence:** the openclaw gateway log
  (`/tmp/openclaw/openclaw-YYYY-MM-DD.log` inside the harness) shows:
  ```
  {"subsystem":"bundle-mcp"} failed to start server "gbrain-hosted"
    (http://host.docker.internal:4300/brains/N/mcp):
    Error: SSE error: Non-200 status code (404)
  ```
  A `curl -X GET` against the same URL also returns 404 (only POST
  is routed).
- **Cause:** openclaw's MCP client uses the **legacy `SSEClientTransport`**
  (the older two-endpoint MCP transport: client sends `GET` to open an
  SSE stream, then `POST`s to the URL the stream emits). Our proxy
  serves only `POST`. Upstream gbrain's own `/mcp` is *also* POST-only,
  so this is fundamentally an openclaw-vs-server transport mismatch,
  not specifically a proxy bug.
- **Fix:** ship a tiny stdio↔HTTPS bridge inside the openclaw runtime
  image. Customer registers the bridge as a stdio MCP server
  (`openclaw mcp set gbrain '{"command":"gbrain-mcp-bridge","args":["--url","https://gbrain.io/brains/N/mcp","--token","gb_ext_..."]}'`).
  Bridge does HTTP POST against the proxy; openclaw stays happy with
  stdio. Alternative: add legacy SSE transport to the mothership proxy
  (heavier — stateful per-token SSE connection management). Bridge is
  the v1 answer.
- **Legibility:** ⚠️ — openclaw logs the SSE 404 cleanly, but the
  agent doesn't surface "I have zero MCP tools" to the user; instead
  it hallucinates a plausible tool surface. Hard to recognize without
  reading the gateway log directly. Improvement axis: surface MCP
  server connection status in the mix tasks (`mix gbrain.harness.info`
  could read the gateway log + show "MCP: gbrain-hosted [FAILED:
  SSE 404]").

### Direct curl POST through the proxy: works ✅

- **Layer:** mcp / proxy
- **Symptom:** `curl -X POST https://gbrain.io/brains/N/mcp -H
  "Authorization: Bearer gb_ext_..." -d '{"jsonrpc":"2.0",...}'`
  returns the brain's response inline (or as SSE-formatted
  `event: message\ndata: {...}` when the brain chose SSE for that
  particular response).
- **Evidence:** verified end-to-end on dev (2026-05-12). A POST
  with a `tools/call put_page` request created `inbox/curl-external-test`
  in brain 5; round-tripped status `created_or_updated` + 1 chunk.
- **Cause:** the mothership proxy + brain runtime correctly implement
  the Streamable HTTP MCP transport on the POST path. Streamable-HTTP
  clients (Claude Desktop, ChatGPT-MCP when shipped, anything using
  `StreamableHTTPClientTransport`) work today.
- **Fix:** n/a — this is the happy path.
- **Legibility:** ✅

---

## Runtime

(the `gbrain-runtime-gbrain` image — Bun + upstream gbrain + a
single-tenant Postgres + pgvector, all under supervisord. Volume at
`/data`.)

### Health monitor flaps healthy ↔ degraded on a ~30s cycle

- **Layer:** runtime / mothership-side health monitor
- **Evidence:** `mix gbrain.brain.info BRAIN=<id>` shows the
  transitions table with a steady pattern of "healthy → degraded
  (app degraded for 3 ticks) → healthy → degraded → …" every ~30s.
  `last_l2` alternates between `ok` and `degraded`. The upstream
  `/health` endpoint, when probed manually, returns `200
  {"status":"ok"}`.
- **Cause:** unconfirmed. Suspect: the L2 probe (mothership
  `HealthMonitor` calling `GET /health` every 30s) occasionally
  times out or sees a 5xx during a slow chunk of the upstream's
  internal work (e.g. while a put_page is mid-embedding), then
  recovers immediately on the next tick.
- **Fix:** TBD. Possible: widen the L2 timeout, require N=2
  consecutive failures before flipping to degraded (we currently
  require N=3 in one direction but flip back on a single ok),
  or move the L2 probe to a private/internal address so it isn't
  contending with public traffic.
- **Legibility:** ⚠️ — the symptom is visible in the transitions
  log, but the underlying cause isn't surfaced. The transitions
  payload `%{"consecutive_failures" => 3, "l1" => "healthy", "l2" =>
  "degraded"}` doesn't include the response time or the response
  body that triggered "degraded." Improvement: log the offending
  L2 response body + duration at the moment of flip.

---

## Web

(workspace LiveViews — notes, search, connections, settings — that
read/write the brain via `Memories.mcp_call/3`.)

*No entries yet.*

---

## Network

(public ingress to the brain, mothership ↔ brain over 6PN in
staging/prod, host loopback in dev.)

*No entries yet.*

---

## Billing

(`Memories.Entitlement` + Stripe subscription pointer. Same
Provision-on-success / no-webhook story as Harnesses for now —
see `docs/harness-failure-modes.md#stripe-success--no-provision`.)

*No entries yet specific to Brain. The Harness entry applies
identically to Brain — same code path.*

---

## DB

(per-tenant `memories`, `memory_entitlements`, `memory_external_clients`,
`memory_pairings`, plus the shared `machines` + `machine_health` +
`machine_health_transitions` tables.)

*No entries yet.*
