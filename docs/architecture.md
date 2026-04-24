# Architecture

Everything specific to tenants — data model, state machine, upgrades, scaling topology — lives under [tenants/](tenants/). Start at [tenants/README.md](tenants/README.md).

## Terminology

| Term | Meaning |
|------|---------|
| **Team** | The billing + ownership unit. One team → one tenant. Members are users with a role on a team. |
| **Team member** | A user who belongs to a team. Roles: `:owner` (billing, plan, invites) or `:member` (use the brain, read the work log). |
| **Tenant** | One team's gbrain instance — a Fly Machine + Volume + config, provisioned after Stripe confirms the team's subscription |
| **Control plane** | Our Phoenix app at `<ourdomain>` — manages teams, tenants, billing, auth, admin |
| **Tenant machine** | A Fly Machine running a team's brain at `{slug}.brain.<ourdomain>` |
| **Channel** | An integration attached to a tenant (outbound email for notifications today; Slack/Gmail when personal use cases re-activate) |
| **Plan** | A pricing tier (folder under `priv/brains/*`) with associated machine size, volume size, features |

## Two-plane architecture

The system is split into two planes that scale and fail independently:

1. **Control plane** — our Phoenix app. Handles auth, billing, tenant lifecycle, admin, health aggregation. Single region (multi-region later). Postgres-backed. Low traffic, low latency sensitivity.

2. **Tenant data plane** — one Fly Machine + Volume per customer, anywhere Fly can run. Each machine runs `gbrain serve` independently. No shared state between tenants. User traffic (Claude Desktop, MCP calls) hits these directly via Fly-proxy — no control plane hop.

Control plane outages don't break customer brains. Tenant failures are isolated to that tenant.

## Directory structure

```
lib/
├── gstack/                          # Business logic (context modules)
│   ├── accounts/                    # Users, auth, OAuth identities
│   ├── tenants/                     # Tenant lifecycle, channels, state
│   ├── billing/                     # Stripe plans, checkout, webhooks
│   ├── infra/
│   │   ├── fly_machines.ex          # Thin Fly Machines REST wrapper
│   │   └── gbrain.ex                # Higher-level gbrain ops (provision, teardown)
│   └── workers/                     # Oban jobs
│       ├── provision_job.ex
│       ├── teardown_job.ex
│       ├── health_check_job.ex
│       └── stripe_reconcile_job.ex
└── gstack_web/
    ├── live/                        # LiveViews (thin — delegate to contexts)
    │   ├── dashboard_live.ex        # Customer home + channel connections
    │   ├── provisioning_live.ex     # "Launching your brain..."
    │   └── admin_tenants_live.ex    # Admin fleet management
    ├── controllers/
    │   └── stripe_webhook_controller.ex
    └── components/                  # UI components (channel cards, etc.)
```

## Data model (control plane Postgres)

```
users(id, email, password_hash, name, inserted_at)
user_identities(user_id, provider, uid, token_jsonb)

teams(
  id, slug, name,
  stripe_customer_id, stripe_subscription_id,
  inserted_at, updated_at
)

team_members(
  id, team_id, user_id, role,        -- role: :owner | :member
  inserted_at
)
-- unique(team_id, user_id)

team_invites(
  id, team_id, email, token,
  invited_by_user_id,
  accepted_at, expires_at, inserted_at
)

tenants(
  id, team_id, slug, status, plan_id, region,
  fly_machine_id, fly_volume_id,
  gbrain_ref, mcp_token_encrypted,
  credentials_jsonb_encrypted,         -- API keys, OAuth tokens
  connected_channels_jsonb,             -- status per channel
  always_on, last_active_at,
  last_healthy_at, suspended_at,
  inserted_at, updated_at
)
-- status: pending | provisioning | ready_for_onboarding | running
--         | degraded | suspended | past_due | archived

tenant_health_checks(tenant_id, kind, ok, latency_ms, payload_jsonb, inserted_at)
tenant_cron_schedules(tenant_id, cron_expr, skill, last_run_at, next_run_at, last_status)

stripe_events(id PRIMARY KEY, type, payload_jsonb, processed_at)
oban_jobs  -- standard Oban schema
```

Per-tenant data (the actual brain) lives in PGLite on the tenant's Fly Volume — NOT in our control plane Postgres.

## Tenant lifecycle

```
created          (user signed up, no tenant yet)
   ↓ Stripe checkout complete
:pending         (tenant row exists, waiting for provision)
   ↓ ProvisionJob starts
:provisioning    (creating volume + machine)
   ↓ Fly Machine healthy + gbrain init complete
:ready_for_onboarding   (user on channel connection page)
   ↓ first channel connected
:running         (active, auto-stop enabled)
   ↓ payment fails or machine dies
:degraded        (auto-restart attempts running)
:past_due        (Stripe subscription past_due)
:suspended       (stopped, volume retained 30d)
:archived        (volume destroyed, final backup retained)
```

All transitions go through the `Tenants` context. Never flip state directly on the schema.

## Provisioning flow

```
Stripe webhook → /webhooks/stripe
   ↓
create_tenant_from_session/1 (Tenants context)
   ↓
enqueue ProvisionJob
   ↓
Oban runs ProvisionJob (idempotent, retry-safe):
   1. Infra.FlyMachines.create_volume(slug, region, size_gb)
   2. Infra.FlyMachines.create_machine(slug, region, image, size, env)
   3. Wait for /health on {slug}.brain.<domain>
   4. Infra.FlyMachines.exec(machine_id, "gbrain init")
   5. Infra.FlyMachines.exec(machine_id, "bun run src/commands/auth.ts create")
   6. Tenants.complete_provisioning(tenant, machine_id, volume_id, mcp_token)
   ↓
Phoenix.PubSub.broadcast("tenant:#{id}", :ready)
   ↓
ProvisioningLive receives → redirects to DashboardLive
```

## Health check strategy

**Sleep-aware** — we don't want health checks waking idle machines.

```
Per minute (Oban cron):
  for each tenant where status in (:running, :degraded):
    case Infra.FlyMachines.get_status(machine_id):
      :started  → probe /health (machine was awake anyway)
      :stopped  → mark :healthy (expected, no wake)
      :failed   → mark :degraded, alert, auto-restart

Per hour (Oban cron, only on awake machines):
  exec "gbrain doctor" → parse JSON → record metrics
```

## Cron wake strategy

Each tenant's gbrain crons (signal-detector, briefings, etc.) are mirrored into `tenant_cron_schedules`. An Oban scheduler at the control plane:

```
Per minute (Oban cron):
  for each row in tenant_cron_schedules where next_run_at <= now:
    - Infra.FlyMachines.start_machine(machine_id)  -- wake if asleep
    - wait for /health
    - Infra.FlyMachines.exec(machine_id, "gbrain run <skill>")
    - update last_run_at, next_run_at
    - machine idles back to sleep via auto-stop after 5 min
```

Hourly job syncs gbrain's actual cron registry → `tenant_cron_schedules` to catch changes.

## Multi-region readiness

Single-region at launch but architected to move:
- Every tenant row has `region`
- No cross-tenant shared state
- Tenants are portable units (volume fork + new machine + same subdomain)
- Fly anycast handles routing; no DNS changes per region
- Control plane stays centralized (not on the hot path)

## Key modules

| Module | Purpose |
|--------|---------|
| `GStack.Infra.FlyMachines` | Thin wrapper around Fly Machines REST API |
| `GStack.Infra.GBrain` | provision/teardown/health_check composed ops |
| `GStack.Accounts` | Users, sessions, OAuth identity linking |
| `GStack.Teams` *(planned)* | Teams, memberships, invites — owners of tenants |
| `GStack.Tenants` | Tenant lifecycle, channel connections, credentials |
| `GStack.Tenants.Tenant` | Ecto schema with state machine |
| `GStack.Billing` | Plans (config-driven), checkout, portal — team is the customer |
| `GStack.Billing.Webhooks` | Stripe webhook handling (idempotent) |
| `GStack.Credentials` | Per-env AES-GCM encrypted secrets, loaded in `runtime.exs` |
| `GStack.Workers.ProvisionJob` | Oban job: create volume+machine, run gbrain init |
| `GStack.Workers.TeardownJob` | Oban job: snapshot+destroy |
| `GStack.Workers.HealthCheckJob` | Oban cron: per-tenant health |
| `GStack.Workers.CronWakeJob` | Oban cron: wake tenants for scheduled gbrain skills |
| `GStack.Workers.StripeReconcileJob` | Oban cron: drift between Stripe and tenant state |

## Credentials

App secrets (Stripe, Google OAuth, Anthropic, Cloak master key) live in
`config/credentials/<target>.yml.enc` — a Rails-style encrypted YAML file
committed to the repo, one per credentials target (dev, test, staging,
production). A 32-byte master key per target unlocks it:

- **dev/test:** key at `config/credentials/<target>.key` (gitignored;
  test.key is committed because the test ciphertext is fakes).
- **staging/production (deployed):** key carried in `CREDENTIALS_KEY` Fly
  secret as `"<target>:<base64key>"` (e.g. `staging:vw2av/…`). The
  prefix names the file; the suffix is the master key. One env var
  carries both pieces — they ship as one string and can't mismatch.

`runtime.exs` parses `CREDENTIALS_KEY` via `GStack.Credentials.parse_env_key/0`
to determine which file to load (prefix wins; falls back to `Mix.env()`
when the prefix is absent or the env var is unset), then decrypts via
`GStack.Credentials.load/1`. `mix release` ships every non-dev/non-test
encrypted file inside the image — the same SHA can deploy to either
staging or production, with the prefix on the key picking which file
gets unlocked.

Editing: `mix credentials.edit ENV=<target>` decrypts to a tmp file, opens
`$EDITOR` (nano, vim, code --wait), validates YAML on save, and atomically
re-encrypts. Bootstrap a new target with `mix credentials.generate ENV=<target>`.

## Layer rules

- **LiveViews are thin.** They handle events and render. All business logic lives in context modules.
- **Contexts are the public API.** Controllers, LiveViews, and Oban jobs call `Tenants.*`, `Billing.*`, `Accounts.*` — never Ecto directly.
- **Infra modules are stateless.** `Infra.FlyMachines` is just a wrapper. No caching, no state, no side effects beyond the HTTP call.
- **Workers don't own business logic.** Oban jobs orchestrate context calls. If a worker is doing real logic, extract it to the context.
- **Idempotency everywhere.** Every Oban job, every webhook handler, every Fly API call must be safe to repeat.
