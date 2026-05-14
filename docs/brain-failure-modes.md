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

### Bootstrap-token banner: first match vs latest match

- **Layer:** pairing
- **Symptom:** Brain machine boots cleanly (L1 + L2 healthy) but pairing fails with `{:magic_link_failed, 401, %{"error" => "Invalid bootstrap token"}}`. Pairing retries forever, brain stays `:not_paired`.
- **Evidence:** `mix gbrain.brain.exec BRAIN=<id> cat /data/.gbrain/serve.log` shows multiple "Admin Token" banners — one per container restart. The mothership extracted the *first* (oldest) token; upstream gbrain invalidates earlier tokens on every restart.
- **Cause:** `Memories.Pairing.extract_bootstrap_token/1` used `Regex.run` which returns the first match. A brain that restarts before pairing (e.g., volume init triggers a re-exec, or staging gets redeployed) accumulates N banners; only the last token is valid.
- **Fix:** `Regex.scan` + `List.last` — always pick the freshest banner. Unit-tested with a multi-banner fixture.
- **Legibility:** ✅ now — test pins the regression. Would have been caught earlier by a "what if the log has N entries" test from the start.

---

## Pairing

(`Memories.Pairing` — mothership consumes the upstream gbrain
bootstrap-token → magic-link → cookie → `register-client` flow,
persists `internal_client_id` + `internal_client_secret_enc` on the
Memory row.)

### Pairing's HTTP calls didn't use the dual-stack helper

- **Layer:** pairing / network
- **Symptom:** Brand-new brain on staging stays unpaired. UI shows
  status pill **Degraded**, banner "Some agents may have trouble
  reaching this brain right now", `Couldn't load pages: :not_paired`,
  uploads fail with `failed: :not_paired`. The pages view
  (`/workspace/brains/:id/pages`) renders but is non-functional.
- **Evidence:** `mix gbrain.brain.info BRAIN=<id>` shows
  `internal_client_id: nil`. The machine itself is fine — L1 healthy,
  upstream gbrain serving `/health` 200. ProvisionMemory's last error
  is `{:health_timeout, ...}` or `{:magic_link_request, %Mint.TransportError{reason: :nxdomain}}`
  — the mothership couldn't even open a TCP socket to the brain.
- **Cause:** `Memories.Pairing` used `Req.get`/`Req.post` directly
  without `connect_options: GBrain.Net.TenantHTTP.connect_options(base_url)`.
  On Fly the brain's base URL is a `.flycast` host which only has
  AAAA records; Req falls through Finch → `:gen_tcp.connect/3`
  defaulting to `:inet` (IPv4) → `:nxdomain`. Same root cause as the
  earlier L2 health-probe failure (`3bc75f9`); same fix had to be
  applied at four more call sites in `pairing.ex`.
- **Fix:** every `Req.{get,post}` in `Memories.Pairing` now passes
  `connect_options: GBrain.Net.TenantHTTP.connect_options(base_url)`
  — `wait_for_health`, `issue_magic_link`, `consume_magic_link`,
  `register_client`. Existing brains stuck in `:not_paired` can be
  recovered by re-running pairing against the live machine
  (`GBrain.Memories.Pairing.ensure_paired(memory)`) — the machine
  itself didn't need to be rebuilt.
- **Legibility:** ⚠️ — the failure was named (`:not_paired` flowed
  to the UI), but pointing at "DNS, IPv6, transport" required
  cross-referencing the earlier health-probe incident. Pattern-level
  defense: a Credo / test that fails when a `Req.` call inside
  `GBrain.Memories.*`, `GBrain.Harnesses.*`, or `GBrain.OpenClaw.*`
  lacks `TenantHTTP.connect_options(...)`. Backlog.

---

## Proxy

(`GBrainWeb.Plugs.MemoryProxy` at `/brains/:id/mcp` — validates
bearer token from `memory_external_clients`, exchanges for an
internal OAuth access token, forwards raw body to the brain
runtime's `/mcp`.)

### Plug.Static InvalidPathError on slugs containing `/`

- **Layer:** web / proxy-adjacent (pages view render after MCP write)
- **Evidence:** full-page navigation to
  `/workspace/brains/:id/pages/inbox%2F<slug>` raises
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

### Bearer-bound legacy SSE: cross-tenant invariant is layered

- **Layer:** mcp (proxy + upstream)
- **Symptom:** A second external client (different bearer, same
  upstream OAuth client) could in principle POST `/messages` on a
  session opened by the first client.
- **Why this can happen:** *All* `memory_external_clients` for a
  given memory share one upstream OAuth client (the memory's
  `internal_client_id`). Upstream gbrain's `/messages` handler binds
  sessions to the upstream `clientId` — different external clients
  see the same `clientId` to upstream, so its check is loose.
- **Why it doesn't break us:** Our proxy's `/messages` handler binds
  sessions to the `external_client_id` (a column on
  `memory_external_clients`), which IS distinct per token. Cross-
  client `/messages` POSTs fall through the proxy's `with` chain to
  `{:ok, %{}}` → 401.
- **Fix:** None needed today — the proxy invariant is enough. Note
  for the future: if we ever expose upstream `/sse` + `/messages`
  directly (no proxy in front), the upstream check needs to be
  tightened to a per-issued-token discriminator (e.g., bind sessions
  on the upstream's row id, not the OAuth client_id).
- **Legibility:** ⚠️ — defense lives in two places; a code reader
  has to know to look at both. The proxy test
  `"session belongs to a different external client → 401"` is the
  pinned regression.

### Bad-gateway responses leak inspect()'d internals

- **Layer:** proxy
- **Symptom:** External callers can see hostnames, OAuth response
  bodies, or `%Mint.TransportError{...}` fragments in the 502
  response body.
- **Why this can happen:** Until 2026-05-12 every error path in
  `MemoryProxy` ended in `bad_gateway(conn, reason)` which
  `inspect/1`'d the reason into the JSON response. Convenient for
  dev, leaks internals in prod.
- **Fix:** `bad_gateway/2` now logs the full reason at warning level
  and returns a generic `%{error: "bad_gateway"}` body. Operators
  pull the detail from Logger; external clients see nothing.
- **Legibility:** ✅ — fix is in `MemoryProxy.bad_gateway/2`.

### Idle SSE streams drop after Cowboy's `idle_timeout` (~60s default)

- **Layer:** proxy / transport
- **Symptom:** Customer says the agent "stops working after a minute
  of waiting". Browser-side logs show the SSE connection closing
  with `EventStream error: network error`.
- **Why this could happen:** Cowboy's per-socket `idle_timeout` resets
  on traffic; if upstream gbrain doesn't emit anything for >timeout,
  the SSE connection from our proxy to the client times out. Upstream
  gbrain doesn't heartbeat its SSE stream.
- **Fix:** the proxy emits `: keepalive\n\n` SSE comments every 30s
  when upstream is silent. Required restructuring `MemoryProxy.stream_sse/5`
  away from the synchronous `Req.request(into:)` pattern — the
  upstream HTTP read now happens in a `spawn_link`'d reader process
  that forwards chunks via messages, and the main loop is a `receive`
  with `after @heartbeat_interval_ms` clause. Client disconnect
  propagates via the link; reader errors propagate via trapped EXITs.
- **Legibility:** ✅ — fix is in `MemoryProxy.sse_loop/1` +
  `upstream_sse_reader/3`. The interval is a module attribute.

### Token exchange happens on every MCP call

- **Layer:** proxy / perf
- **Symptom:** Latency on every `tools/call` includes an extra HTTP
  round-trip from mothership to upstream gbrain to mint an access
  token. Cumulative effect over an agent loop is noticeable.
- **Why this could happen:** `Memories.exchange_external_for_access_token/1`
  is called per-request from `MemoryProxy.{call, sse, messages}`.
  Each call did the OAuth `client_credentials` round-trip.
- **Fix:** `GBrain.Memories.TokenCache` — ETS-backed cache keyed on
  `external_client_id`, value is `{access_token, expires_at_unix}`.
  `Memories.exchange_external_for_access_token/1` now hits the cache
  first; on miss (no entry, or entry within 30s of expiry) it does
  the round-trip and caches. `revoke_external_client/1` and
  `set_external_client_enabled(_, false)` both invalidate eagerly
  so a paused/revoked token never gets a free hour on the back of a
  stale cache hit (defense-in-depth — the auth-step DB filter is the
  authoritative gate, but the cache shouldn't carry phantoms).
- **Legibility:** ✅ — fix is in `Memories.access_token_for/2` and
  `Memories.TokenCache`. Cache cohabits the supervision tree next to
  MCPSessions.

---

## Runtime

(the `gbrain-runtime-gbrain` image — Bun + upstream gbrain + a
single-tenant Postgres + pgvector, all under supervisord. Volume at
`/data`.)

### No queue worker — Minions intelligence-tier jobs never drain

- **Layer:** runtime / image (supervisord)
- **Symptom:** No visible symptom for the put_page → facts path (facts extraction goes through an *in-process* singleton queue inside `gbrain serve`, not Minions — see next entry). The real symptom is that any *Minions-queued* job (filesystem `extract`, `sync`, `backlinks`, `autopilot-cycle`, future shell/subagent jobs submitted via MCP `submit_job`) sits in `minion_jobs` forever with `status=available`, never `claimed`.
- **Evidence:** `gbrain jobs stats` (via `mix gbrain.brain.exec BRAIN=<id> -- gbrain jobs stats`) shows a growing backlog with `claimed: 0`. `select status, count(*) from minion_jobs group by status` on the brain Postgres shows rows piling up in `available` indefinitely.
- **Cause:** the `gbrain-runtime-gbrain` image started `gbrain serve --http` but no Minions queue worker, so any submitted Minion jobs accumulate untouched. Storage-tier work (chunk + embed + tag reconcile) runs inline inside `importFromContent` so it appears to "just work" — and facts extraction runs in the in-process queue — masking the missing-worker symptom until somebody submits a real Minion job and watches it never get claimed.
- **Fix:** add a `[program:jobs-worker]` block to `docker/runtimes/gbrain/supervisord.conf` running `gbrain jobs work --max-rss 2048` under `user=gbrain`, `priority=20` (start after `gbrain-serve`). Re-build + push the runtime image; bump `priv/plans/brain-starter/plan.md` `docker.image:` to the new sha; recreate existing brains via `mix gbrain.brain.upgrade BRAIN=<id>` (or `Memories.recreate_machine/1`).
- **Why not the full `gbrain autopilot` daemon:** autopilot submits an `autopilot-cycle` job every interval whose sync phase calls `git pull` against the brain dir. Our hosted brains have no git remote (markdown lives only in Postgres, ingested via MCP), so sync would fail hard every cycle. The worker alone covers anything the mothership submits via MCP `submit_job`.
- **Caveat (not fixed by this entry):** the bundled `extract` Minion handler in upstream gbrain calls `runExtractCore` which is *FS-only* — it walks `dir` looking for markdown files. For hosted brains with no filesystem-synced markdown (`/data` is just Postgres data + config), submitting `extract` returns `pages_processed: 0` no matter what. The DB-source extract path (`extractLinksFromDB`) exists only in the `gbrain extract` CLI dispatcher, not the worker handler. Either patch upstream so the handler honors `source: 'db'`, or rely on the in-process facts queue (which already runs DB-side fact extraction inline).
- **Legibility:** ⚠️ — symptom is silent until you submit a Minion job and watch it stall. No mothership-side warning fires. Improvement: surface "Minions backlog" + worker status on the brain detail page.

---

### Facts extracted but invisible to mothership `recall`

- **Layer:** runtime / upstream gbrain `recall` operation
- **Symptom:** `Memories.mcp_call(memory, "recall", %{})` returns `facts: [], total: 0` even though direct SQL against the brain's `facts` table shows dozens of rows.
- **Evidence:** `select count(*), visibility, source_id from facts group by visibility, source_id` shows `N | private | default`. `recall` returns empty. The Anthropic LLM call IS happening — mothership inference-proxy logs show successful `POST /inference/anthropic/messages` requests from the brain on every `put_page`.
- **Cause:** upstream gbrain's `recall` operation hard-filters by `visibility=world` for any remote caller (`ctx.remote !== false`). New facts extracted via the `facts_backstop` post-write hook default to `visibility=private`. The mothership reaches the brain via MCP, so it's always remote — never sees its own brain's facts.
- **Fix (interim):** to surface facts in the workspace UI, query the brain's `facts` table directly from the mothership (would require a new `Memories.list_facts/2` that uses `exec` or a privileged DB connection rather than MCP), OR open an upstream issue to add a scope (`facts:read:private`) that an authenticated mothership client can hold.
- **Legibility:** ❌ — completely invisible failure shape. The work happens (LLM called, facts written), but every downstream surface that reads via MCP says "no facts." Looks identical to "extraction broken." Improvement: any new `recall` surface in the workspace UI must explicitly note "world-visible only" or route around MCP.

---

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

### Bogus `<machine-name>.<app>.flycast` DNS form

- **Layer:** adapter / network
- **Symptom:** Every mothership→brain HTTP call (pairing, L2 probe, MCP, OAuth) gets `:nxdomain` before the first byte. Brain UI shows persistent `Degraded`. `mix gbrain.brain.info` shows `app_health: :unreachable`.
- **Evidence:** `:inet.gethostbyname(~c"gbrain-machine-47.gbrain-machines-staging.flycast", :inet6)` returns `{:error, :nxdomain}` from inside the mothership. `<app>.flycast` (without the per-machine prefix) DOES resolve.
- **Cause:** The Fly adapter constructed per-machine flycast URLs as `<machine-name>.<app>.flycast`. Fly does not allocate that DNS form. Per-machine routing through flycast is done via the `fly-force-instance-id` HTTP header against `<app>.flycast`, not via DNS.
- **Fix (interim):** Use `<app>.flycast` + `fly-force-instance-id` header (the route the adapter took today).
- **Fix (canonical):** [The Machines-as-facade refactor](../docs/architecture.md#per-tenant-fly-app) moves to one Fly app per tenant — `<app>.flycast` resolves to the single machine in that app; no per-instance header needed at all.
- **Legibility:** ⚠️ — silent for days because the symptom (`:unreachable`) looked like a generic network failure, not a wrong-DNS bug. A deploy-time smoke that resolves the first tenant's flycast hostname would have caught it on day one.

### Per-machine app routing for legacy tenants

- **Layer:** adapter
- **Symptom:** After a Fly adapter rewrite, a subset of tenants becomes silently unreachable. UI shows `:unreachable` / `:degraded`; the workload itself is fine.
- **Evidence:** `machine_fly_details.app_name` for the unreachable rows points at an older app-naming convention than the one the current adapter constructs URLs for. `fly apps list` confirms the legacy apps still exist with their machines running.
- **Cause:** Adapter naming/routing convention changed in code without (a) a migration to move existing tenants to the new convention or (b) dual-shape support in the adapter for old + new.
- **Fix:** Either migrate the rows + Fly resources to the new shape, or have the adapter honor `machine_fly_details.app_name` per row. Per the refactor, we standardized on one Fly app per tenant and wiped legacy rows on staging (production never carried any).
- **Legibility:** ❌ — totally invisible until a user opened the workspace and noticed `Unreachable` pills. Worth a periodic reconciliation job: every `entitlement` row with a `subscription_id` should have a machine the mothership can reach.

### HealthDerivation refused L2-only `:healthy`

- **Layer:** health derivation
- **Symptom:** Legacy machines whose workload responds 200 on `/health` (L2 OK) but whose platform has no L1 check configured stay at `:unknown` forever. UI shows `:unreachable`.
- **Evidence:** `health_status: :unknown`, `last_l1: "unknown"`, `last_l2: "ok"`, `consecutive_failures: 7000+` from days of broken-wire probes accumulating.
- **Cause:** `HealthDerivation.derive/1` for `l1: :unknown, l2: :ok` held the previous status (which was `:unknown` for those rows). The L2 success couldn't break the cycle.
- **Fix:** Treat `l1: :unknown, l2: :ok` as `:healthy`. Asymmetric on purpose: L1 *failing* (`:unhealthy`) is still `:degraded`; only *missing* L1 signal is treated as benign. Test pinned.
- **Legibility:** ✅ now — the derivation table has a test per cell. Would have been caught earlier by a (4 × 4 × 5) property test enumerating every `(prev × l1 × l2)` combo.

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
