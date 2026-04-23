# Tenants

A **tenant** is one team's brain. Concretely: a row in the `tenants` table plus a Docker container + named volume (or a Fly Machine + Volume in prod). Everything the control plane knows about that team's gbrain is either on the row or derivable from it.

Ownership: `tenants.team_id` points at the team that owns the brain. Team members (`team_members` join table) all share access. Billing attaches to the team. The old `tenants.user_id` (single-user ownership) is being replaced — see [../plans/group-think-pivot.md](../plans/group-think-pivot.md) and [../plans/data-model-cleanup.md](../plans/data-model-cleanup.md).

For the high-level two-plane picture see [../ARCHITECTURE.md](../ARCHITECTURE.md). For how tenants pick up new runtime images see [upgrades.md](upgrades.md). For the multi-region target shape see [topology.md](topology.md). For the data model (pages, workflows, tools, git-as-substrate, sharing) see [pages.md](pages.md).

## The schema

`GStack.Tenants.Tenant` (`lib/gstack/tenants/tenant.ex`). Grouped by purpose:

### Identity and ownership

| Field | Purpose |
|-------|---------|
| `slug` | Globally unique, stable. Doubles as the container name (`gbrain-<slug>`) and volume name. Regex-validated: lowercase alphanumeric + dashes, 2–63 chars. |
| `team_id` | The team that owns this brain — FK to `teams`. All members of the team share access. Replaces the legacy `user_id` column. |
| `stripe_subscription_id` / `stripe_customer_id` | Billing linkage (on `teams`, not on `tenants`). The tenant reads them through the team; shown here for reference. |

### What it's running

| Field | Purpose |
|-------|---------|
| `ability` | String id of the `priv/abilities/<id>/` folder (e.g. `"people_notes"`). Says *what this brain does*. |
| `plan_id` | Pricing tier. Drives machine size + included features. |
| `region` | Where the tenant runs. Single-region at launch; field exists for portability. |
| `gbrain_ref` | The `GBrain.current_version/0` string at the time this container was last provisioned or upgraded. Linchpin of the upgrade system — see [upgrades.md](upgrades.md). |

### Where it lives

| Field | Purpose |
|-------|---------|
| `machine_id` / `volume_id` | Platform ids (Docker container name + volume name in dev; Fly Machine + Volume in prod). Filled by `complete_provisioning/2` once the machine is up. |
| `host` / `port` | How the LiveView and exec path reach the container. |
| `mcp_token_encrypted` | Per-tenant bearer token. Cloak-encrypted at rest, auto-decrypts on read. The container uses it to call back into Phoenix for Google token minting — the refresh token never leaves our DB. |

### Integrations and observability

| Field | Purpose |
|-------|---------|
| `connected_channels` | JSONB map: `%{"gmail" => %{"connected" => true, "connected_at" => "..."}}`. OAuth identities from pre-checkout flow onto the tenant here. Ability unlock decisions read from this. |
| `last_healthy_at` | Stamped by `Tenants.record_health/1` whenever a health check passes. |
| `last_active_at` | Stamped when the tenant transitions to `:running`. |
| `suspended_at` | Stamped on `Tenants.suspend/1`. |

## State machine

`status` is an `Ecto.Enum`. The allowed transitions are defined in `Tenant.@allowed` (`tenant.ex:78-87`) and enforced by `Tenant.transition_changeset/3`. Attempting an illegal move returns a changeset error — the row never enters an invalid state.

```
                     ┌──────────────────────────────┐
                     │                              │
pending ──► provisioning ──► ready_for_onboarding ──► running ──► degraded
   │                                │                    │           │
   └─► archived                     ├─► suspended ◄──────┤           │
                                    └─► archived         ├─► past_due│
                                                         └─► archived│
                                                                     │
                    suspended ──► running ──► archived ◄─────────────┘
                         └────────────────► archived

archived is terminal.
```

| Status | Meaning |
|--------|---------|
| `pending` | Row exists, Stripe confirmed payment, container not yet created. User sees "Turn brain on." |
| `provisioning` | `ProvisionJob` is actively creating the volume + container and waiting for `gbrain doctor` to pass. |
| `ready_for_onboarding` | Container is up and healthy; user hasn't talked to it yet. |
| `running` | Active. `last_active_at` has been stamped. |
| `degraded` | Health check failed; auto-restart attempts running. |
| `suspended` | Stopped by us (missed payment, manual suspend). Volume retained. Can transition back to `:running`. |
| `past_due` | Stripe subscription past_due. Grace period before suspend. |
| `archived` | Terminal. Volume destroyed, final backup retained. No further transitions. |

## Lifecycle

Every state mutation funnels through `GStack.Tenants.*` — controllers, LiveViews, and Oban jobs call context functions, never the schema directly.

1. **Checkout completes.** Stripe webhook → `Tenants.create_from_checkout/1` creates a `:pending` row with Stripe ids attached and a slug derived from the chosen ability. `sync_oauth_channels/1` copies the user's connected Google providers (Gmail, Calendar) onto `connected_channels`.

2. **User clicks "Turn brain on."** `Tenants.enqueue_provision/1` inserts a `ProvisionJob` into Oban's `:provisioning` queue.

3. **ProvisionJob runs** (`lib/gstack/workers/provision_job.ex`). It transitions `:pending → :provisioning`, builds the container env via `container_env/1`, calls `GBrain.provision/2` (create volume → create machine → wait for `gbrain doctor`), then `Tenants.complete_provisioning/2` which:
   - Transitions `:provisioning → :ready_for_onboarding`.
   - Stamps `machine_id`, `volume_id`, `host`, `port`.
   - Stamps `gbrain_ref` to `GBrain.current_version/0` (via `stamp_gbrain_ref/1`) so the upgrade sweeper knows whether this container is current. Callers can override with an explicit `gbrain_ref` in the attrs map.

4. **First interaction.** `Tenants.mark_running/1` moves the tenant to `:running` and stamps `last_active_at`.

5. **Ongoing health** — periodic checks call `Tenants.record_health/1` to bump `last_healthy_at`. Failures drop the tenant to `:degraded`.

6. **Billing changes** — missed payments → `:past_due`, cancellation → `:archived`.

## Channel connections

Two functions drive everything:

- `Tenants.set_channel_connected/3` — adds or updates an entry in `connected_channels`. Stamps `connected: true` and `connected_at` (ISO8601). Caller can pass extra settings (e.g. `%{"scope" => "readonly"}`) which get merged.
- `Tenants.set_channel_disconnected/2` — removes the entry entirely.

The tenant's `ability` determines which channels are *required*. The container reads `connected_channels` on boot to know which integrations are live.

## Useful inspection primitives

Already on `GStack.Tenants`:

| Function | Use |
|----------|-----|
| `list/0` | All tenants, newest first. |
| `count/0` | Total count. |
| `get!/1` / `get_by_slug/1` / `get_by_stripe_subscription/1` / `get_by_user/1` | Lookups. |
| `stale_for_upgrade/0` | Tenants whose `gbrain_ref` is behind `GBrain.current_version/0`. |

And on `GStack.Infra.GBrain`:

| Function | Use |
|----------|-----|
| `status/2` | Platform's view of the machine (`:started` / `:stopped` / `:failed` / `:missing`). |
| `doctor/2` | Parse `gbrain doctor --fast --json` output from inside the container. |
| `healthy?/2` | True iff the doctor report says ok. |
| `run/3` | Run an arbitrary `gbrain` subcommand inside the container. |
| `ask/3` | Send a message to the openclaw agent inside the container. |

Until a `/admin/tenants` LiveView exists, these are the inspection path — use `iex -S mix phx.server` and call them directly. An admin UI is a thin LiveView over these functions; no new abstractions needed.
