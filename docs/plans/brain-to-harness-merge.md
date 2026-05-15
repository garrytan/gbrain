# Plan — Brain → Harness merge

Collapse `GBrain.Memory` into `GBrain.Harness`. After this lands there is
one product (Harness), one runtime image (OpenClaw + gbrain bundled),
one workspace URL space (`/workspace/harnesses/:harness_id/*`), and
**no external-agent MCP surface** (deferred — when we want Claude
Desktop / Cursor / ChatGPT, we revive the parked
`experiment/claude-desktop-oauth` branch).

Supersedes `docs/plans/brain-runtime-merge.md`, which was the prior
shape (Brain stays distinct, Harness is one of many MCP clients).
That framing's dead.

## Why now

A Harness today is OpenClaw with no durable knowledge layer. A Brain
today is gbrain with no agent on top. They're the two halves of one
product. Splitting them was a useful framing for billing + provisioning
exploration, but every shipped feature has needed both, every test
exercise touches both, and the "attach this brain to that harness"
ceremony is overhead we don't get value from. Garry ships gbrain
*inside* openclaw upstream — we mirror that.

The cutover is cheap right now: zero production data, staging is
wipable.

## End state

- **One schema**: `harnesses`, `harness_entitlements`. No `memories`,
  `memory_*`, `memory_external_clients`, `memory_*_machines`. The
  unified `machines` table stays unchanged — only the Memory-side
  companion tables drop.
- **One runtime**: `gbrain-runtime-harness:<sha>` running supervisord
  over **postgres + openclaw + gbrain serve --http** in one container.
  Volume holds postgres data, gbrain markdown, openclaw state, all
  under `/data`.
- **One URL space**: every workspace surface under
  `/workspace/harnesses/:harness_id/*`. The current Memory pages
  (Lately / People / Records / Timeline) move over verbatim. Schedule
  stays. **Skills is revived** at `/workspace/harnesses/:id/skills`
  (currently admin-only at `/admin/harnesses/:id/skills`).
- **No external MCP proxy**. Drop `MemoryProxy` plug + controller +
  `/brains/:id/mcp` routes + `memory_external_clients` table + the
  whole "mint a token for Claude Desktop" surface. If/when we add
  external agents, revive the parked OAuth branch (which already has
  the right shape) on top of Harness.
- **Customer-facing label stays "Brain"**. End users read "your Brain
  thinks about X" — the internal `Harness` module name is just our
  word for the unified runtime.
- **Plan upgrades = Stripe Customer Portal link**. One outbound link
  in the workspace; Stripe handles plan changes. No in-app upgrade
  UI.

## Port layout (the one architectural decision)

Inside the bundled image, three HTTP servers want listeners:

| Service | Port | Notes |
|---|---|---|
| openclaw gateway | **18789** | Unchanged. Existing `Harnesses.@harness_gateway_port`. |
| openclaw-to-gbrain-host plugin | **18790** | Unchanged. Pinned in `packages/openclaw-to-gbrain-host/README.md`. |
| gbrain serve --http | **18791** | **Moves from 18789** (today's Brain runtime port). |

The mothership talks to gbrain over `gbrain-app-<id>.flycast:18791`
(Fly) or `127.0.0.1:<docker-mapped>` (dev). The openclaw inside the
container talks to gbrain at `http://127.0.0.1:18791/mcp` —
configured at first-boot via `openclaw mcp add gbrain ...` driven by
the existing `attach_mcp_server` helper.

## Phase order

Each phase = one commit (unless explicitly multiple). Atomic, reversible
except where called out.

### Phase 0 — Plan + bundled image scaffold

1. **This plan doc.**
2. **Bundled image scaffold**: `docker/runtimes/harness/Dockerfile`
   merges the openclaw + gbrain image layers. `supervisord.conf`
   runs postgres + openclaw gateway + gbrain serve (18791) +
   openclaw-to-gbrain-host plugin. Compiles + builds locally with
   `mix gbrain.runtime.build harness`. Nothing in the rest of the
   app references it yet — dead code until Phase 7.

### Phase 1 — Schema: pairing fields onto Harness

3. **Migration** adds `internal_client_id :string`,
   `internal_client_secret_enc :binary` to `harnesses`. Same shape
   the Memory schema had. Reversible.

### Phase 2 — Port Pairing + TokenCache to Harnesses

4. **`Harnesses.Pairing`** (mirror of `Memories.Pairing`) — runs on
   harness first-boot, mints upstream OAuth client_credentials
   against the bundled gbrain on 18791, writes them onto the
   Harness row.
5. **`Harnesses.TokenCache`** (mirror of `Memories.TokenCache`) —
   caches the exchanged upstream access tokens. Key tuple becomes
   `{:internal, harness.id}`. Memory equivalents stay until Phase 6
   cutover. **`MCPSessions` is NOT ported** — it tracked SSE
   sessions for external agents; without that surface, it's dead.

### Phase 3 — Mothership queries gbrain through Harnesses

6. **`Harnesses.mcp_call/3`** + the query helpers the new LVs need
   (`list_pages`, `search`, `list_facts`, `list_entities`,
   `get_page`, `put_page`, etc.) — passthroughs that hit gbrain at
   `:18791` using the Harness's pairing creds. Copy of the Memory
   shape; deliberately not extracted into a shared module yet
   (Memory dies in Phase 6).

### Phase 4 — UI move: Lately / People / Records / Timeline / Skills

7. **LiveViews ported**: `HarnessLatelyLive`, `HarnessPeopleLive`,
   `HarnessPersonLive`, `HarnessRecordsLive`, `HarnessTimelineLive`,
   `HarnessSkillsLive` (from the admin version). Each reads from a
   Harness using the new query helpers.
8. **Sidebar extended**: `harness_sidebar.ex` `nav_for/1` gets the
   new sections in order — Chat · Lately · People · Records ·
   Timeline · Notes · Schedule · Skills · Settings.
9. **Router**: new `/workspace/harnesses/:harness_id/*` routes added
   alongside existing `/workspace/brains/*`. **Both work** during
   the transition; old goes away in Phase 5.

### Phase 5 — URL break: drop /workspace/brains/\*

10. **Delete `/workspace/brains/*` routes** + every
    `memory_*_live.ex` LiveView + `memory_sidebar.ex` + their
    tests. Grep gate: `grep -rn 'MemoryLive\|MemoryLatelyLive\|...' lib/ test/`
    returns zero.

### Phase 6 — Drop external MCP surface

11. **Delete the external proxy**: `MemoryProxy` plug,
    `MemoryProxyController`, `/brains/:id/{mcp,sse,messages}` routes,
    `Memories.ExternalClient` schema + `memory_external_clients` table,
    `Memories.MCPSessions`. Grep gate: `grep -rn '/brains/' lib/ test/`
    returns zero (only `priv/content/docs/brain/*` survives — that's
    customer-facing branding, not API).

### Phase 7 — Plan consolidation + image rename

12. **One plan tier**: drop `priv/plans/brain-starter/`. The
    `harness-starter` plan's `docker.image:` bumps to
    `registry.fly.io/gbrain-runtime-harness:<sha>`. `mix gbrain.runtime.publish`
    learns the `harness` runtime name.
13. **Drop /checkout/brain** routes + `Billing.CheckoutController.brain`
    actions + `~p"/checkout/brain"` link in the org dashboard.

### Phase 8 — Cutover wipe + Memories module delete

14. **Migration** (irreversible — per `CLAUDE.md` raise
    `Ecto.MigrationError "irreversible: …"` in `down/0`): drops
    `memories`, `memory_entitlements`, `memory_external_clients` (if
    not already gone), and any remaining Memory companion tables.
15. **Delete `GBrain.Memories`**: every file under
    `lib/gbrain/memories/`, `lib/gbrain/workers/{delete,provision}_memory.ex`,
    every `mix gbrain.brain.*` task, every `Memories.*` boundary
    export in `lib/gbrain.ex`. Operator runs `./gb staging mix gbrain.wipe -- --reconcile`
    after deploy.

### Phase 9 — Stripe Customer Portal link

16. **In-workspace link**: tile or button in the org dashboard /
    harness settings that goes to `https://billing.stripe.com/...`
    (Customer Portal URL generated server-side via
    `Stripe.BillingPortal.Session.create/1`). One controller action,
    one button. Plan changes + payment-method updates + cancellation
    all happen on Stripe's side.

## Out of scope

- **External agent connection (Claude Desktop, ChatGPT, Cursor).**
  Parked on `experiment/claude-desktop-oauth`. Bring it back when
  we have a customer asking for it.
- **Group chat UI.** Today's `HarnessChatLive` (single human ↔
  agent) stays as is. Multi-human group chat is a future feature.
- **Data migration.** Staging is wipable; the cutover is destructive.
- **Production deploy.** Staging only.

## Open questions

1. **OpenClaw plugin port-pinning.** The `openclaw-to-gbrain-host`
   plugin's README says port 18790 — verify it's configurable via
   env if we ever need to move it. Not blocking for V1.
2. **`Harnesses.@harness_gateway_port` becomes a function** that
   returns 18789 in V1 (and might return different ports for
   different runtime kinds if we ever have more than one). Defer
   making it a function until we need it.
3. **`Harnesses.Pairing` lifecycle** — does it run on every boot
   (idempotent re-pair if creds are missing) or only on first
   provision? Memory's version runs on first boot only; the
   creds persist on the volume. Mirror that.

## Critical files for implementation

- `lib/gbrain/harnesses.ex` — gains the query passthroughs + pairing
  call
- `lib/gbrain/harnesses/harness.ex` — gains `internal_client_id` +
  `internal_client_secret_enc`
- `lib/gbrain_web/router.ex` — new harness routes, old brain routes
  dropped
- `docker/runtimes/harness/Dockerfile` — the new image
- `priv/repo/migrations/<ts>_add_harness_pairing_creds.exs` — Phase 1
- `priv/repo/migrations/<ts>_drop_memory_tables.exs` — Phase 8
  (irreversible)
- `lib/gbrain.ex` — boundary exports get scrubbed of `Memories.*`,
  gain `Harnesses.{Pairing,TokenCache}`

## Sequencing note for the human

`lib/gbrain.ex` and `lib/gbrain_web/router.ex` are also touched by
the in-flight **email-signin** work in the working tree. When this
merge lands those files, conflicts are likely. Strategy: either
land email-signin first then start this merge (cleanest), or rebase
email-signin's working tree over this merge's commits as we go.
