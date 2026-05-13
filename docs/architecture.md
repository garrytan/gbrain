# Architecture

GBrain is a Phoenix LiveView app that lets users provision and run gbrain instances ("brains") without touching a terminal. Sign in, create a brain by clicking an ability, talk to it.

The **customer-facing** setup guide (provision a brain, mint a connection, wire it into Claude Desktop) lives at `/docs/brain/*` on the marketing site — source under `priv/content/docs/brain/*.md`. This doc is the internal architecture reference.

## Terminology

| Term | Meaning |
|------|---------|
| **User** | A person who signed in. Lives in `users`. Has zero or more `customers` rows (Stripe Customer link, lazy-created on first payment). |
| **Org** | The billing + membership unit. Owns harnesses. Has a name, a `payor_user_id` (the human responsible for billing), and a set of `org_memberships` (`:admin` or `:member`). |
| **Harness** | A user-paid runtime instance. Owned by an org. At most one Stripe subscription via `harness_entitlements`; at most one compute machine via `machines`. |
| **Plan** | A pricing tier — a folder under `priv/plans/<id>/plan.md` with frontmatter (price, machine size, claude tokens) loaded at compile time by `GBrain.Plans`. |
| **Ability** | An outcome-shaped feature unlock — a folder under `priv/abilities/<id>/ability.md`. Clicking one is the entry point to creating a Harness configured to do that thing. |
| **Machine** | The compute layer. 1:1 with a Harness at any moment. Status: `pending → provisioning → running → degraded → stopped → destroyed`. |
| **Adapter** | A `GBrain.Infra.MachineAdapter` implementation. Docker in dev, Fly in staging/prod. Per-adapter detail tables (`machine_fly_details`) hold provider-specific metadata. |
| **Target** | A deploy destination — `staging` or `production`. Both compile with `MIX_ENV=:prod`; differ in credentials + Fly resources. Selected via `GBRAIN_TARGET` at runtime. Distinct from `MIX_ENV` (build env). |
| **Mothership / control plane** | This Phoenix app. Manages users, orgs, harnesses, billing, auth. Single-region (Fly), Postgres-backed. |

## The three web sections

The web layer is split into three named sections, reflected in routes, file paths, and module names. See [CLAUDE.md](../CLAUDE.md#web-layer-three-sections) for the full table.

| Section | URLs | Modules |
|---|---|---|
| Marketing | `/`, `/abilities/:id`, `/privacy` | `GBrainWeb.Marketing.*` |
| Auth | `/auth/google/*`, `/session` | `GBrainWeb.Auth.*` |
| Billing | `/checkout/*` | `GBrainWeb.Billing.*` |
| Workspace | `/workspace`, `/workspace/account`, `/workspace/orgs/:id` | `GBrainWeb.Workspace.*` |
| Admin (reserved) | `/admin/*` | `GBrainWeb.Admin.*` |

Marketing is anonymous-friendly. Workspace requires sign-in. Auth and billing are cross-cutting flows that move users between marketing and workspace.

## Two-plane shape

The system splits into two planes that scale and fail independently:

1. **Mothership / control plane** — this Phoenix app. Handles auth, billing, harness lifecycle, admin (later). Single region, Postgres-backed. Low traffic, low latency sensitivity.

2. **Harness runtime data plane** — one machine + volume per brain, anywhere the configured `MachineAdapter` can run them. In dev that's Docker on the developer's laptop; in staging/prod it's Fly Machines. Each runtime is independent — no shared state across brains.

Mothership outages don't break running harnesses. Harness failures are isolated to that harness.

The two planes also exchange **three flows** at runtime:

- **Liveness: mothership → brain (HTTP, polled).** `HealthMonitor` ticks every 30s and probes the openclaw gateway's `/healthz` (Harness) or the gbrain MCP server's `/health` (Memory). Result lands in `machine_health` (the unified compute table — applications point at it via `harnesses.machine_id` / `memories.machine_id`) and broadcasts on `machine_health:<machine_id>`. See "Health observability" below and [`docs/healthcheck.md`](healthcheck.md).

- **Notes + cron: mothership → brain (HTTP, on demand).** For workspace UI reads, the mothership calls the `openclaw-to-gbrain-host` plugin's HTTP server inside the brain at `/gbrain/notes` and `/gbrain/cron`, gated by a per-request HS256 JWT. Pooled connections, ~10-15ms warm.

- **Reasoning stream: mothership → brain (WS, long-lived).** For each `:running` brain mothership opens a long-lived WS via `OpenclawGateway.subscribe` to the harness's gateway and streams `sessions.messages.subscribe` events (tool calls, intermediate thoughts) into `openclaw_messages` rows tagged `:agent_event`. The chat LiveView renders them inline, refresh-survives, multi-viewer. See `docs/plans/agent-reasoning-stream.md` for the design.

## Health observability

Every running Harness and Brain (Memory) is health-probed by a single
`HealthMonitor` GenServer in the mothership. The monitor combines two
signals per machine on each tick:

- **L1 — machine alive.** Platform-owned. Docker's `HEALTHCHECK` daemon
  / Fly's `services.checks` engine runs the actual probe; mothership
  reads the result via the existing `MachineAdapter.machine_health/2`
  callback. Free at scale because the platform is already polling.
- **L2 — workload responding.** Mothership-owned. An auth'd call on
  the runtime's existing data plane — OAuth `client_credentials` for
  Memory's `/mcp`; channel-stamped token for OpenClaw's gateway. No
  new auth surface; no new persistent connection.

A pure function (`HealthDerivation.derive/1`) combines the two probes
plus per-machine history (consecutive failures, prior status) into a
single derived status: `:healthy / :degraded / :starting /
:unreachable / :unknown`. The derived status is what the UI pill
displays; the four-way distinction between L1, L2, lifecycle (operator
intent), and derived (current observation) is documented in
[`docs/healthcheck.md`](healthcheck.md).

State lives in Postgres on `machine_health` (one row per
`machines.id`, transition-driven writes only). The Harness or Memory
that points at the machine doesn't carry health columns of its own —
the application layer is just the durable handle on top of compute.
LiveView subscribes to `machine_health:<machine_id>` for push updates.

## Targets

A **target** answers "which prod is this?" — `staging` or `production`. Both targets build the same way (`MIX_ENV=:prod`); they differ in their credentials, the Fly app they run as, and the Fly resources they manage. `MIX_ENV` is a *build-time* concept (Elixir's `:dev` / `:test` / `:prod`); a target is a *runtime* concept (where the prod build is actually deployed).

```
targets/
├── staging/
│   ├── fly.toml                 # mothership Fly app config
│   ├── credentials.yml.enc      # Stripe, OAuth, Anthropic, Cloak key
│   └── credentials.key          (gitignored — supplied via Fly secret in deploys)
└── production/                   (when it exists)
    ├── fly.toml
    └── credentials.yml.enc
```

Mix env credentials (`config/credentials/dev.yml.enc`, `config/credentials/test.yml.enc`) are *not* targets — they're for local Mix invocations and never enter a release artifact.

**Runtime selection:**

- `GBRAIN_TARGET=staging` (or `production`) names the target. Loads `targets/<name>/credentials.yml.enc`.
- `GBRAIN_TARGET_KEY=<base64key>` is the master key (a Fly secret in deployed envs; read from `targets/<name>/credentials.key` locally).
- When `GBRAIN_TARGET` is unset, the runtime falls back to the mix-env layout — what dev and test rely on.

**Why targets carry through to tenant Fly resources.** The Fly adapter constructs every shared app name as `gbrain-machines-<target>` and every Fly machine name inside it as `gbrain-machine-<machines.id>`. That means a staging mothership, by the structural shape of the names it generates, can never address production resources. See [`docs/plans/fly-adapter.md`](plans/fly-adapter.md) for the multi-tenant isolation design.

**Mix tasks for managing target assets:**

```bash
mix targets.list                  # all known targets, file presence
mix targets.info staging          # paths and presence for one target
mix targets.generate <name>       # mint key + empty enc for a new target
mix targets.edit <name>           # decrypt → $EDITOR → re-encrypt
mix targets.fly_secrets <name>    # push targets/<name>/secrets.env to `fly secrets import`
```

Each task takes a positional target name, then falls back to the `GBRAIN_TARGET` env var, then to `staging` (operator default — production has to be explicit). The full stand-up flow is in [`docs/runbooks/target-setup.md`](runbooks/target-setup.md).

**Runtime images** — the Docker images tenants run on — are target-agnostic infrastructure, so they live in a parallel `gbrain.runtime.*` task family instead of `targets.*`:

```bash
mix gbrain.runtime.fly_setup [<id>]                      # create registry-only Fly apps (chicken before publish's egg)
mix gbrain.runtime.build [<id>]                          # build locally → gbrain-runtime-<id>:dev
mix gbrain.runtime.publish [<id>] --tag <tag> [--tag …]  # build + push to registry.fly.io/gbrain-runtime-<id>
mix gbrain.runtime.verify                                # check every plan's docker.image: resolves in its registry (CI gate)
```

Day-to-day: `verify` runs as a CI gate on PRs, `publish` runs as a CI workflow on push to main. The other two are operator tools for fresh setup or manual overrides. Detailed walk-through: [`docs/runbooks/runtime-image.md`](runbooks/runtime-image.md).

## Data model (control plane Postgres)

```
users(id, email, name, picture, …)
oauth_identities(id, user_id, provider, sub, email, …)

customers(id, user_id [unique], stripe_customer_id [unique])

orgs(id, name, payor_user_id [→ users])

org_memberships(id, org_id, user_id, role)
-- unique(org_id, user_id) — role in :admin | :member

harnesses(id, org_id, name, machine_id [→ machines, nullable])

harness_entitlements(id, harness_id [unique], stripe_subscription_id [unique nullable])

memories(id, org_id, name, runtime,
         machine_id [→ machines, nullable],
         internal_client_id, internal_client_secret_enc [encrypted])

memory_entitlements(id, memory_id [unique], stripe_subscription_id [unique nullable])

machines(id, adapter, status, external_id, endpoint_url, last_healthy_at)
-- adapter in :docker | :fly
-- status: :pending | :provisioning | :running | :degraded | :upgrading | :stopped | :destroying | :destroyed
-- pure infra; no FK to any application. Harnesses and Memories
-- point at this row via their own `machine_id`.

machine_fly_details(id, machine_id [unique], app_name, fly_machine_id, volume_id, fly_region, private_host)

machine_health(id, machine_id [unique], status, reason, layer,
               consecutive_failures, last_probed_at, last_l1, last_l2)

machine_health_transitions(id, machine_id, from_status, to_status, reason, layer, payload, at)

machine_transitions(id, machine_id, from_status, to_status, source, reason, metadata, occurred_at)

openclaw_credentials(id, harness_id [unique], auth_token [encrypted])

openclaw_messages(id, harness_id, user_id, role, content, run_id, meta, inserted_at)
-- role in :user | :assistant | :system | :agent_event
-- run_id groups :agent_event rows from one openclaw run
-- meta carries the AgentEvent kind + agent-specific payload

oban_jobs  -- standard Oban
```

Per-harness data (the actual brain content — markdown notes, agent state) lives on the runtime's volume, not in this Postgres. `openclaw_messages` is a render cache + multi-player attribution + reasoning-trail layer on top of openclaw's own session JSONL on the volume.

## Slugs vs IDs

User-created entities (orgs, harnesses) are addressed by integer primary key in URLs. **No slugs on user entities.** `Brad Gessler`'s org URL is `/workspace/orgs/42`, not `/workspace/orgs/brad-gessler`. Validation, derivation, and collision-handling friction was not worth the prettier URL in a logged-in app.

Catalog content (`priv/abilities/<id>/`, `priv/plans/<id>/`) keeps folder-name-as-id because those are file system paths. Their public URL slugs use kebab-case per [http.md](http.md).

## Brain lifecycle

```
(no harness — user is browsing marketing)
   ↓ user clicks an ability on / or /abilities/:id
   ↓ if not signed in → /auth/google?ability=:id (OAuth round-trip)
/checkout/start?ability=:id
   ↓ Orgs.ensure_default_for(user)         — auto-create org if none
   ↓ derive harness attrs (name from ability.title; default plan)
   ↓ stash :pending_harness in session
   ↓ Stripe Checkout
   ↓
/checkout/success?session_id=…
   ↓ create Harness row
   ↓ create BrainEntitlement (links Stripe subscription)
   ↓ Harnesses.enqueue_provision(harness) → Oban job
   ↓ redirect to /workspace
   ↓ (background) Workers.ProvisionHarness runs:
        Harnesses.provision/1 →
          adapter.create_volume(name)
          adapter.create_machine(name, env: …)
          machine row: pending → provisioning → running
```

State transitions go through changeset functions on `Brains.Machine` (state-machine validator). Never flip status directly.

## Two axes: adapter (compute) vs agent (software)

Every harness at any moment is one `(adapter, agent)` combo. These two axes are **orthogonal** and stay decoupled in code, schema, and naming.

| Axis | What it is | Today's values | Determines |
|---|---|---|---|
| **Adapter** | Compute substrate — where the workload runs | `:docker` (dev), `:fly` (prod) | How the mothership *addresses* the runtime. Hidden behind `GBrain.Machines`. Adapter-specific extras live in `machine_<adapter>_details` tables (only `machine_fly_details` today). |
| **Agent** | Software running inside that runtime | `:openclaw` (today; future: `:hermes`, …) | What protocol the mothership *speaks* once connected. What auth shape the agent expects. What state lives in the harness's volume. Agent-specific tables on the mothership side (e.g. `openclaw_messages`, `openclaw_credentials`). |

The adapter axis lives on `machines`; the agent axis lives on `harnesses.agent`. The agent is on the harness (not the machine) because it's persistent across machine recreates: same volume + new container = same agent. Per-agent state never goes into a polymorphic `agent_*` table with a `:type` column — separate tables per agent, per the rule in CLAUDE.md.

**Connecting** = `Machines.http_get/http_post/…` (the facade resolves the address). **Operating** = use the agent's protocol client. Application code never assembles URLs, never sees headers or transport opts — that's the facade's job.

See [docs/plans/harness-control-channel.md](plans/harness-control-channel.md) for the full Phase 2 protocol/transport/auth design that lives on top of this split.

## Compute facade and the adapter

`GBrain.Machines` is the **only thing application code touches** for compute. The premise: *compute provisioning is its own thing — "give me a server I can run shit on" — and brain/harness are applications you install on the server.* Applications never import `GBrain.Infra.*` or construct tenant URLs.

```
Application contexts (Memories, Harnesses)
                  │  Machines.{provision, destroy, http_get, http_post, exec, …}
                  ▼
GBrain.Machines (pure compute facade)
                  │  adapter callbacks
                  ▼
MachineAdapter (Docker | Fly | Stub)
```

### Facade public API

| Group | Functions |
|---|---|
| Lifecycle | `provision(spec)`, `destroy(machine)`, `start(machine)`, `stop(machine)`, `restart(machine)` |
| HTTP | `http_get(machine, port, path, opts)`, `http_post(machine, port, path, opts)`, `http_request(machine, port, opts)`, `http_stream(machine, port, opts, chunk_fn)` |
| Ops | `exec(machine, cmd)`, `get_status(machine)`, `machine_health(machine)` |
| Lookup | `get(id)`, `current_machine_for(owner)`, `get_health(machine)`, `list_runnable()`, … |

`spec` is platform-agnostic: `%{image, size, memory_mb, volume_gb, env, health_check_path}`. No `:app_name`, no `:fly_*`, no Docker-only fields.

Example — same code on dev (Docker) and staging (Fly):

```elixir
def app_health(%Memory{} = memory) do
  case current_machine(memory) do
    %Machine{} = m -> Machines.http_get(m, 18789, "/health") |> classify_health_response()
    nil -> :unknown
  end
end
```

### Adapter behaviour (small surface)

Implementations: `GBrain.Infra.Adapters.{Docker, Fly, Stub}`. Each implements:

- `create_machine(spec)` — ensures whatever platform resources are needed. Returns `{:ok, %{id, endpoint: %{host, port}}}`.
- `destroy_machine(machine)` — tears everything down.
- `start_machine / stop_machine / restart_machine`.
- `endpoint(machine, port)` — the only network primitive. Maps `(machine, internal_port)` to a reachable `{host, port}`.
- `exec(machine, cmd)`, `get_status(machine)`, `machine_health(machine)`.

That's the entire callback set. If you find yourself wanting `per_call_opts/0`, `instance_headers/2`, `endpoint_for/2 + notes_endpoint_for/2`, or `ensure_app/0`, the abstraction is leaking — push it into `Machines` instead.

Per-adapter detail rows hold provider-specific metadata. Today only `machine_fly_details` exists. Adding a new adapter means a new behaviour implementation plus optionally a new `machine_<x>_details` table.

### Per-tenant Fly app

On Fly, each tenant gets its own Fly app — `gbrain-app-<machines.id>` — with exactly one machine inside, named `gbrain-machine-<machines.id>`. App-wide flycast (`<app>.flycast`) resolves to that one machine; no `fly-force-instance-id` header gymnastics. Matches [Fly's per-tenant blueprint](https://fly.io/docs/blueprints/per-user-dev-environments/): separate flycast IP per tenant, separate 6PN network namespace, separate secrets, separate deploy lifecycle.

`fly apps list` shows `gbrain-app-47`; `fly machine list --app gbrain-app-47` shows `gbrain-machine-47`. Names match Fly's terminology — readers know which Fly resource is which from the name alone.

Safety (the `Infra.Adapters.Fly.Safety` module) enforces the naming via `@valid_app_re = ~r/^gbrain-app-\d+$/` and a control-plane blocklist (`gbrain`, `gbrain-staging`, `gbrain-production`, `gbrain-staging-runtime`, …). Cross-target isolation comes from Fly org scoping (staging and production live in different Fly orgs; staging tokens can't authenticate against the production org).

### Docker dev

Docker has no "app" concept — each tenant is a single container named `gbrain-machine-<machines.id>` with its own volume mounted at `/data` and a unique loopback host port per internal port. `Machines.http_get(machine, 18789, "/health")` resolves to `http://127.0.0.1:<host-port>/health`. Application code is unchanged.

The asymmetry between *container reaching mothership* (`host.docker.internal:4300`) and *mothership reaching container* (`127.0.0.1:<host-port>`) is hidden inside the Docker adapter's `endpoint/2`.

## Stripe billing

- The **user** is the Stripe Customer (lazy-created on first payment, stored in `customers`).
- Each **harness** has its own subscription via `harness_entitlements.stripe_subscription_id`.
- The **org's payor** (`orgs.payor_user_id` → user) is who's billed for the org's harnesses.

Catalog → Stripe Price sync is automatic: `GBrain.Plans` loads `priv/plans/*/plan.md`, derives a `stripe_lookup_key` like `plan_starter_16900`, and `Billing.Stripe.ensure_price/1` finds-or-creates the Price + Product on first checkout. Adding a tier is a PR that drops a folder.

We treat anything that lives on Stripe as Stripe's source of truth. Local rows hold the link (subscription id, customer id) and any cache fields explicitly needed for hot paths — period_end, trial_end, etc. are queried on demand.

## Boundary enforcement

`:boundary` (Hex package) checks at compile time that:

```
GBrainWeb  ──→  GBrain (Memories, Harnesses, …)  ──→  GBrain.Machines  ──→  GBrain.Infra
 (web)         (application contexts)               (compute facade)      (Fly | Docker)
```

Two boundary rules backed by compile-time enforcement:

1. **Web never reaches into Infra.** If a controller wants to provision a machine, it goes through `Memories.provision/1` (which goes through `Machines.provision/1`), not `Workers.ProvisionMemory.new/1` directly.

2. **Application contexts never reach into Infra or `Req`.** `Memories`, `Harnesses`, and friends go through `GBrain.Machines` for every compute operation. `:boundary` blocks the `MachineAdapter` import; a one-line CI grep gate (`Req.` in `lib/gbrain/memories/`, `lib/gbrain/harnesses/`, `lib/gbrain_web/plugs/memory_proxy.ex` → red build) blocks the back door.

See [CLAUDE.md](../CLAUDE.md#architecture-boundaries) for the full rules and how to handle a boundary warning.

## Key modules

| Module | Purpose |
|--------|---------|
| `GBrain.Accounts` | Users, OAuth identities, sessions |
| `GBrain.Customers` | User → Stripe Customer link, lazy-created |
| `GBrain.Orgs` | Orgs, memberships, payor pointer, `ensure_default_for/1` |
| `GBrain.Plans` | Plan-tier catalog loaded from `priv/plans/*` |
| `GBrain.Abilities` | Ability catalog loaded from `priv/abilities/*` |
| `GBrain.Brains` | Brain CRUD + entitlement + provision/destroy |
| `GBrain.Brains.{Brain, Entitlement, Machine, MachineFlyDetail}` | Schemas |
| `GBrain.Workers.ProvisionHarness` | Oban job calling `Harnesses.provision/1` post-checkout |
| `GBrain.Machines` | Compute facade — `provision/destroy/start/stop/restart`, `http_get/http_post/http_request/http_stream`, `exec/get_status/machine_health`. Only thing application contexts touch for compute. |
| `GBrain.Infra.MachineAdapter` | Behaviour. Lifecycle (`create/destroy/start/stop/restart_machine`) + one network primitive (`endpoint(machine, port)`) + ops (`exec`, `get_status`, `machine_health`). Called only by `Machines`. |
| `GBrain.Infra.Adapters.{Docker, Fly, Stub}` | Adapter implementations. Fly = one app per tenant (`gbrain-app-<id>`). |
| `GBrain.Billing.Stripe` | Checkout session creation, Price find-or-create, session retrieval |
| `GBrain.Credentials` | Encrypted credentials per env (see below) |
| `GBrain.Secrets` | Credential-shape patterns + boot-env check + drop_boot_secrets + redactor. The runtime side of the encrypted bag — keeps real keys out of tenants and out of logs. |
| `GBrain.Secrets.LoggerAlarm` | `:logger` handler scanning every log emission for high-stakes credential shapes; fires fatal Sentry capture on match. |

## Credentials

App secrets (Stripe, Google OAuth, Anthropic, Cloak master key) live in `config/credentials/<target>.yml.enc` — a Rails-style encrypted YAML file committed to the repo, one per target (dev, test, staging, production). A 32-byte master key per target unlocks it:

- **dev/test:** key at `config/credentials/<target>.key` (gitignored; `test.key` is committed because the test ciphertext is fakes).
- **staging/production:** key carried in the `CREDENTIALS_KEY` env var as `"<target>:<base64key>"` (e.g. `staging:vw2av/…`). One env var, no mismatch possible — the prefix names the file, the suffix is the master key.

`runtime.exs` parses `CREDENTIALS_KEY` via `GBrain.Credentials.parse_env_key/0` to pick the file (prefix wins; falls back to `Mix.env()` when absent), then decrypts via `GBrain.Credentials.load/1`. `mix release` ships every non-dev/non-test encrypted file in the image — the same SHA deploys to either staging or production with `CREDENTIALS_KEY` selecting which file unlocks.

Editing: `mix credentials.edit ENV=<target>` decrypts to tmp, opens `$EDITOR`, validates YAML on save, atomically re-encrypts. Bootstrap a new target with `mix credentials.generate ENV=<target>`.

### Secrets in motion — keeping them out of tenants

The encrypted bag is the source of truth for *which* secrets exist. The separate question is *how* they flow inside the running mothership, and what stops them from reaching a tenant container. That's a five-layer defense:

1. **Allow-list:** `GBrain.Machines.@tenant_env_allowlist` — only seven specific env-var names can ever appear in a tenant machine's env. `validate_tenant_env!/1` raises on anything else at the top of `provision/2` and `recreate/2`.
2. **Boot self-check:** `GBrain.Secrets.check_boot_env!/0` refuses to start if a high-stakes credential shape (Anthropic, OpenAI, Fly macaroon, Stripe, Google OAuth) appears in OS env outside the boot-carrier slots.
3. **OS-env cleanup:** `GBrain.Secrets.drop_boot_secrets/0` clears boot carriers from `System.get_env` after `runtime.exs` has read them into Application config. From there the value lives only in BEAM memory — not `/proc/<pid>/environ`, not inherited by `System.cmd` children.
4. **Proxy egress:** the inference proxy strips credential-bearing response headers and runs `GBrain.Secrets.redact/1` on forwarded bodies + the bad-gateway Logger.warning.
5. **Fire alarm:** `GBrain.Secrets.LoggerAlarm` — `:logger` handler that pages Sentry at `fatal` level if any high-stakes credential shape ever reaches a log line, throttled to one event per kind per minute.

See [docs/secrets.md](secrets.md) for the threat model, the layer-by-layer contract, and the procedures for adding a new secret / a new tenant env var / a new credential shape pattern.

## Layer rules

- **LiveViews and controllers are thin.** They handle events and render. Business logic lives in context modules (`Harnesses`, `Orgs`, `Customers`, `Plans`).
- **Contexts are the public API.** Controllers, LiveViews, and Oban jobs call `Harnesses.*`, `Memories.*`, `Orgs.*`, etc. — never Ecto's `Repo` directly from the web layer.
- **Applications use the Machines facade for compute.** `Memories` and `Harnesses` go through `GBrain.Machines.*` for `provision/destroy/exec/http_get/http_post/…`. They never import `MachineAdapter`, never construct tenant URLs, never import `Req` for tenant HTTP calls.
- **Infra modules are stateless.** `Infra.Adapters.*` are just wrappers. No caching, no state, no side effects beyond the HTTP/CLI call.
- **Workers don't own business logic.** Oban jobs orchestrate context calls. If a worker is doing real logic, extract it to the context.
- **Idempotency everywhere.** Every Oban job, every webhook handler, every external API call must be safe to repeat.

## Harness runtime: tenant isolation invariant

Many Harnesss run as separate containers on the same Linux host. The
isolation rule: **no brain container has a network listener reachable
from outside itself.**

Today (V1, `docker exec`-based control plane):

- The Dockerfile has no `EXPOSE` directives.
- The openclaw gateway runs `--bind loopback` (127.0.0.1 only).
- The mothership reaches the gateway by `docker exec` into the
  container — which goes through the docker daemon, **not** over the
  network. The loopback bind is enough.
- supervisord uses a unix socket at `/tmp/supervisor.sock` for
  control. No TCP control plane.
- mDNS broadcasting is disabled (`discovery.mdns.mode=off`) so the
  gateway doesn't advertise itself on the docker bridge.

`test/runtime_image_security_test.exs` static-checks the Dockerfile,
supervisord.conf, and entrypoint.sh on every test run. Anything that
would regress these (an `EXPOSE`, a non-loopback `--bind`, an
`inet_http_server` for supervisord, mDNS re-enabled) fails CI loudly.

When Phase 2 lands (the mothership↔gateway WS bridge that replaces
`docker exec`), the gateway must bind on something the mothership can
reach — at which point we have to:

1. Drop `--auth none`. Use per-harness token auth on the gateway.
2. Bind on a brain-specific docker network interface, not `0.0.0.0`,
   or expose via a unix socket bind-mounted into the mothership.
3. Update or delete the static checks above with an explicit
   replacement that asserts the *new* invariant (e.g. "binds only on
   the mothership-private network", "auth is non-`none`").

Heartbeats from container → mothership (Phase 2 health monitoring)
are **outbound only**, no listener required in the container. Safe by
construction.
