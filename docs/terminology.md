# Terminology

The word "brain" is overloaded across this project's neighborhood. Read this before reading anything else.

| What you'll see | What it means |
|---|---|
| `gbrain` (lowercase) | The OSS knowledge layer at [garrytan/gbrain](https://github.com/garrytan/gbrain) — Postgres/pglite + markdown brain repo + skills + MCP server. The thing the harness runs inside. |
| `GBrain` (CamelCase) | Our Elixir namespace + OTP app. The Phoenix mothership that hosts harnesses. |
| `GBrain.Harness` | Our schema for the *hosted unit* — machine + volume + the openclaw agent runtime, with gbrain installed inside (pglite mode) and registered as openclaw's stdio MCP server. What an org buys. |
| `harness.agent` (the runtime field) | Which agent runtime is *inside* a Harness — `:openclaw` today, future `:hermes`. Reads naturally as "this harness's agent." |
| "agent" (the customer's MCP client) | What the customer brings — Claude Code, Cursor, etc. — and points at a Harness over MCP. We don't host this. (External MCP surface is parked; revive `experiment/claude-desktop-oauth` if a customer asks for it.) |

The framing: **a Harness wraps an Agent + gbrain + integrations** — one product, one runtime image, one workspace URL space (`/workspace/harnesses/:id/*`).

## Schema/concept dictionary

- **Org** = the billing + membership unit. Owns harnesses. Has a `name` and `slug`. One human is the `payor` (the user whose Stripe customer is billed for the org's harness subscriptions).
- **Org member** = a user who belongs to an org via `org_memberships`. Two roles: `:admin` (CRUD harnesses, manage members) or `:member` (use any harness — V1 is free-for-all).
- **Customer** = a row linking a user to their `stripe_customer_id`. Created the first time the user pays. One customer per user; many subscriptions per customer.
- **Harness** = the runtime instance — what the org creates, names, and uses. Owned by an org. Has at most one `Harnesses.Entitlement` (Stripe subscription pointer) and points at at most one `Machine` via `harnesses.machine_id`. Provisioning happens after Stripe confirms payment.
- **Plan** = a folder under `priv/plans/<id>/plan.md` — the sellable tier. Frontmatter is split into adapter-namespaced blocks: `stripe:` (lookup_key + price_cents), `docker:` (image), `fly:` (size + memory_mb + volume_gb). `Billing.Stripe` find-or-creates against `stripe.lookup_key`; `Harnesses.provision/1` reads `docker.image` + `fly.*` for the machine config. Adding a tier or rolling an image is a PR.
- **Ability** = a folder under `priv/abilities/<id>/` — an outcome-driven, packaged unlock (frontmatter + markdown body). Team-research abilities are the current hero set; personal ones are parked.
- **Machine** = the actual compute (Docker container in dev, Fly Machine in staging/prod). One global `machines` table — pure infra (CPU/memory/volume/network/external_id/status). No FK to any application; the application points at the machine via its own `machine_id` (Harness today, future kinds later). Status: `pending → provisioning → running → degraded → stopped → destroyed`. Companions: `machine_fly_details`, `machine_health`, `machine_health_transitions`, `machine_transitions`.
- **Health status (observation) ≠ Machine status (intent).** `machine.status` is what the lifecycle wants the machine to be doing (`:pending → :provisioning → :running → :degraded → :upgrading → :stopped → :destroying → :destroyed`). `health.status` is what the monitor *currently observes* (`:healthy / :degraded / :starting / :unreachable / :unknown`). They overlap on `:degraded` — same word, different field, different meaning. Read both, not just one. Full breakdown in [`healthcheck.md`](healthcheck.md).
- **Adapter** = an `Infra.MachineAdapter` implementation. The Harness's `machine.adapter` field records which one was used. Per-adapter detail tables (`machine_fly_details`) hold provider-specific metadata.
- **Target** = a deploy destination for the mothership — `staging` or `production`. Both build with `MIX_ENV=:prod`; they differ in which credentials they unlock and which Fly resources they touch. Selected at runtime via `GBRAIN_TARGET`; assets live under `targets/<name>/`. Distinct from `MIX_ENV` — that's the build env, "target" is where it deploys.

  **Target → public hostname** (load-bearing; don't confuse them):

  | Target | Public hostname | Fly app | Fly org |
  |--------|-----------------|---------|---------|
  | `staging` | `gbrain.lol` | `gbrain-staging` | `gbrain` |
  | `production` | `gbrain.io` | `gbrain-production` | `gbrain-production` |

  Source of truth: `targets/<target>/fly.toml` → `PHX_HOST`. Domain ownership is also visible via `flyctl certs list --app <fly-app>`. **Staging is `.lol`. Production is `.io`. These are permanent — `.lol` stays on staging, do not "cut it over."**
- **Work log** = the UI surface that shows the org what its harnesses have been doing — cron fires, crawls, findings, notifications. Read off openclaw's session state; no separate persistence.
- **Control plane** = our Phoenix app (manages users, orgs, harnesses, billing, auth). Sometimes called the *mothership* in the planning docs.
- **Mothership** = synonym for control plane in `docs/plans/`.
