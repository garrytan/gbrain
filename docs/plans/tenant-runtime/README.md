# Tenant runtime — implementation alternatives

This folder is the **implementations layer** of [../tenant-runtime.md](../tenant-runtime.md). The parent plan defines the problem (per-tenant agent runtime, VM-isolated, mothership-orchestrated, scale 1k–10k, mostly-idle workloads). This folder picks the *how*.

Each plan satisfies the parent's settled constraints (VM isolation, persistent volume, mothership-driven lifecycle, backup/restore as DR). They differ on engineering cost, vendor coupling, idle-cost shape, and operational surface.

## The three implementations

| Plan | One-line | Engineering cost | Idle-cost shape | Vendor coupling |
|---|---|---|---|---|
| [custom-agent.md](custom-agent.md) | Custom Go agent on commodity VMs (any cloud), Phoenix.Channel WSS, restic backups | ~8–10 weeks; ~1000 LOC of agent + protocol + ops | Always-on (you pay for the VM 24/7) | None — pluggable across providers via adapter |
| [fly-native.md](fly-native.md) | Tenant = a Fly Machine; mothership talks to the Machines HTTP API; volume snapshots for backup | ~2–3 weeks; ~3 substantive PRs | Always-on by default; auto-stop available with cold-start cost | Locked to Fly |
| [sprites.md](sprites.md) | Tenant = a sprite; mothership becomes the event router and pokes sprites awake on demand; built-in checkpoints for backup | ~3–4 weeks; ~3–4 substantive PRs | Pay-per-second; sprites sleep automatically when idle | Locked to sprites.dev (small/young vendor) |

## Side-by-side: what each one is and isn't

| Dimension | custom-agent | fly-native | sprites |
|---|---|---|---|
| Per-tenant VM | yes (any provider) | yes (Firecracker on Fly) | yes (Firecracker on sprites.dev) |
| Mothership↔tenant protocol | custom WSS via Phoenix.Channel | provider HTTP API (`/exec`, machine state polling) | provider HTTP API + per-sprite URL with bearer token |
| In-tenant agent | custom Go binary (long-lived) | none (provider's management plane is the agent) | tiny HTTP shim on :8080 (~50 lines) |
| Real-time presence | push (WSS heartbeat) | pull (poll machine state every 15–30s) | implicit (last-poked-at is exact) |
| Backups | restic per-tenant repo, S3-compatible storage, Cloak'd passwords | provider volume snapshots | provider checkpoints + monthly off-platform export to S3 |
| Wake/sleep model | always-on | always-on or auto-stop (cold-start ~1–2s) | auto-sleep on idle (cold-start ~1–2s, warm ~100–500ms) |
| Long-running work | fine — agent is always there | fine — machine stays running | acknowledge-and-detach pattern; sprite stays awake while command runs |
| Scheduling | mothership Oban (provider has no scheduler) | mothership Oban (provider has no scheduler) | mothership Oban (sprite cannot self-wake; mothership is the only clock) |
| Trust boundary | Firecracker / hypervisor isolation per provider | Firecracker microVM | Firecracker microVM |
| Provider portability | high — adapter pattern, swap providers | none — Fly-only | none — sprites.dev-only |
| Migration off | rebuild image on new provider, restore restic | snapshot → export → restore on new provider | export checkpoint → restore on new provider |

## How to choose between them

The parent plan defers the decision. The shape of the choice:

- **If "time to first paying tenant" dominates**, fly-native and sprites are both ~3 weeks. custom-agent is ~3 months. Don't pay that cost without a reason — and "we might need it later" isn't a reason yet.
- **If the workload is genuinely idle** (tenants awake <2–3 hours/day), sprites is meaningfully cheaper than always-on alternatives. The cost curve crosses around 3–8 hours/day of activity, above which the always-on options win.
- **If we anticipate provider portability or BYOC mandates** (a customer who insists on AWS, or a compliance regime that requires customer-controlled keys), custom-agent earns its weight. It's the only one where moving providers is "write a new adapter" rather than "rebuild the runtime layer."
- **Vendor risk** runs in the opposite direction of engineering cost. custom-agent has the least (commodity VMs, commodity tools); fly-native depends on a proven vendor; sprites depends on a young one.

The honest read: **fly-native or sprites for V1**, with custom-agent reserved for the moment the choice is forced — by scale, by a customer, by a pricing change. The Tenants context abstracts `provision / exec / snapshot / destroy` symmetrically across all three, so the migration cost from V1 to custom-agent is bounded.

## What each plan contains

Each implementation plan covers:

- Architecture diagram and what's actually running
- What we build vs. what we delete
- Lifecycle map (provision → exec → backup → restore → upgrade → teardown)
- Trust model and auth
- Health checks and observability
- Failure modes and the migration path away from the choice
- Phase-1 milestone breakdown (PRs, scope)
- Open decisions

Read the one(s) you're evaluating end-to-end before picking. The trade-offs aren't capturable in a single table.
