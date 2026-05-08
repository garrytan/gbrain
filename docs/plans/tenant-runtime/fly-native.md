# Implementation: Fly Machines as the tenant abstraction

**One of three implementations of [../tenant-runtime.md](../tenant-runtime.md).** See [README.md](README.md) for the side-by-side comparison.

**Status:** designed 2026-04-25.

**Optimizes for:** time to first paying tenant. ~70% less engineering than the custom-agent plan.
**Costs:** locked to Fly. Per-tenant cost ceiling at scale (~$85/mo always-on, $10-25/mo with auto-stop on idle workloads).

## Summary

Each tenant is a Fly Machine in a shared Fly app (`gbrain-tenants-<env>`). Phoenix talks to Fly's HTTP API to provision, exec, snapshot, and destroy tenants. **There's no agent on the tenant** — Fly's own management plane is the agent.

## Architecture

```
                  ┌─────────────────────────────┐
                  │   Phoenix mothership        │
                  │   (gbrain-staging on Fly)   │
                  │                             │
                  │   Tenants context           │
                  │     ↓ uses                  │
                  │   GBrain.Fly.Machines       │
                  │   (HTTP client over Req)    │
                  └──────────────┬──────────────┘
                                 │ Fly Machines API
                                 │ auth: FLY_API_TOKEN
                                 ▼
                  ┌────────────────────────────────────┐
                  │  Fly app: gbrain-tenants-staging   │
                  │                                    │
                  │   ┌──────────┐  ┌──────────┐  ...  │
                  │   │ Machine  │  │ Machine  │       │
                  │   │ tenant-A │  │ tenant-B │       │
                  │   │ + Volume │  │ + Volume │       │
                  │   └──────────┘  └──────────┘       │
                  └────────────────────────────────────┘
```

One Fly app holds many tenant Machines. Phoenix orchestrates them via Fly's HTTP API.

## What this implementation does NOT build

The biggest selling point — what we're choosing not to do:

- `gbrain-agent` Go binary
- Phoenix.Channel WSS plumbing for tenants
- `socket_token` Phoenix.Token + JTI auth
- `MachineAdapter` behaviour + adapter implementations
- restic backup orchestration + per-tenant repos + Cloak'd passwords
- cloud-init template + retry helpers + version-pinned installs
- Per-tenant ops SSH key DB schema + key rotation
- Self-hosted agent binary on `priv/static/`
- Connect-rate-limit + reconnect-storm handling
- PTY-over-WSS protocol (use `flyctl ssh console -t` instead)
- Custom restore drill (Fly Volume snapshot/restore is a one-call API)

Net: roughly 70% of the engineering work in the custom-agent plan, deleted.

## What this implementation does build

Small. The Phoenix app gets:

1. **`GBrain.Fly.Machines`** — a thin Elixir client around `Req` for Fly's Machines API. ~400 lines.
2. **Tenants context updates** — `Tenants.provision/1`, `Tenants.exec/2`, `Tenants.snapshot/1`, `Tenants.destroy/1` all delegate to `Fly.Machines`.
3. **Stripe → provision wiring** — already mostly there; just connect the webhook to `Tenants.provision/1`.
4. **Backup Oban worker** — daily job per tenant calling `Fly.Machines.snapshot_volume/1`. Weekly automated restore drill.
5. **Observability** — `prom_ex` + Loki + Grafana, same as custom-agent. Plus Fly's built-in machine logs/metrics.
6. **Phoenix cluster** — same as custom-agent (DNSCluster wired, run 2 nodes).

That's the V1 build list. Phase 1 collapses to ~3 substantive PRs vs. ~8 for custom-agent.

## How each lifecycle phase works

| Phase | How it's done |
|---|---|
| Provision | `POST /v1/apps/gbrain-tenants/machines` with image, env, mounted volume |
| Register | mothership receives 201 with `machine_id`, `host` (`<id>.vm.<app>.internal`), stamps tenant row |
| Health | mothership polls `GET /v1/.../machines/<id>` (or uses Fly's machine health checks); also runs `gbrain doctor` via `/exec` periodically |
| Exec one-shot | `POST /v1/.../machines/<id>/exec` with command; returns combined stdout/stderr/exit |
| Interactive shell (PTY) | `flyctl ssh console -t -a gbrain-tenants --machine <id>` (or programmatic API) |
| Backup | `POST /v1/.../volumes/<id>/snapshot` |
| Restore | `POST /v1/.../volumes` with `source_snapshot_id` |
| Upgrade (image) | snapshot, create new machine with new image attached to new volume from snapshot, swap, destroy old |
| Teardown | `DELETE /v1/.../machines/<id>` + `DELETE /v1/.../volumes/<id>` after grace |

## Trust model

Fly Machines are Firecracker microVMs. VM-isolation requirement satisfied natively.

## Auth

- **Mothership → Fly API:** `FLY_API_TOKEN` (one Fly secret).
- **Mothership → tenant exec:** through Fly's `/exec` API, which uses Fly auth. No per-tenant token to mint, store, or rotate.
- **Tenants don't talk to mothership directly** in this model. If we ever need that (e.g., for live presence or push notifications from tenant to mothership), we'd add a tiny WSS client to the runtime image — but Fly's machine state polling covers most needs.

## Health checks

Two layers:

1. **Fly's own machine health.** Built-in. Fly will restart unhealthy machines according to the machine's restart policy. Surfaced via the API as machine state.
2. **gbrain doctor exec.** A periodic Oban job runs `Fly.Machines.exec(machine_id, ["gbrain", "doctor", "--fast", "--json"])` and parses the result. Same observability story without the agent.

For real-time presence (which the agent provided "for free" via WSS in custom-agent), we poll Fly's machine state every 15-30s. Less granular than push but adequate for our scale and operator needs.

## Backup and DR

Fly Volume snapshots are the mechanism. Built-in API:

```elixir
# Daily snapshot per tenant
{:ok, snapshot_id} = Fly.Machines.snapshot_volume(volume_id)

# DR: create new volume from snapshot, attach to new machine
{:ok, new_volume} = Fly.Machines.create_volume(app, region, source_snapshot_id: snapshot_id)
{:ok, new_machine} = Fly.Machines.create_machine(app, image: ..., mounts: [%{volume: new_volume.id, ...}])
```

**No restic, no per-tenant encryption keys, no Cloak.** Fly snapshots are encrypted at rest (Fly's docs claim AES-256). We're trusting Fly's encryption.

### Caveat: defense in depth is weaker than custom-agent's restic

Loss of Fly account = loss of all backup access. With custom-agent + restic, you'd need to lose the Cloak key AND Fly account to lose backups; with this implementation, losing the Fly account is enough.

For our threat model (B2B teams with editorial/research data, not regulated industries), Fly's at-rest encryption is sufficient. **If a customer signs up that requires customer-controlled-key backup encryption, that's a forcing function for moving to custom-agent.**

### Tested restore is still V1

A weekly automated test in staging picks a random tenant, snapshots, restores to a new machine, verifies `gbrain doctor` passes, destroys the temp tenant. Same gate as custom-agent. The mechanism is just `Fly.Machines.create_volume + create_machine` instead of a custom restic pipeline.

## Observability

Fly provides:
- Machine logs via `fly logs -a gbrain-tenants -i <machine_id>` (per-machine, queryable)
- Machine metrics via Fly's Grafana integration (CPU, memory, network)
- Machine state changes via Fly's events API

We still want our own dashboards for tenant business state (last_chat, last_crawl, etc.) — that comes from gharness runtime data, queried via `exec` into the container.

Net: ~60% of the observability story comes from Fly for free.

## Operator access / break-glass

Two layers of operator access into a tenant machine, parallel to custom-agent's:

1. **Provider rescue (primary, used 95%+ of the time).** `flyctl ssh console -a gbrain-tenants --machine <id>` — uses Fly auth (independent of mothership). When mothership is down, this still works as long as Fly's control plane is up. Fly's `/exec` API is the programmatic equivalent.
2. **Mothership-driven exec (routine ops).** Phoenix calls `Fly.Machines.exec(machine_id, [...])` on behalf of an operator action. Audit-logged per call. Bounded blast radius — a leaked Fly token, scoped to deploy-only, can't directly touch tenant data outside the API surface.

**No fleet-wide SSH key.** Tenant access goes through Fly auth or the API; we never distribute a private key that would authorize root SSH on every machine.

The downside vs. custom-agent: if the Fly API or Fly's SSH proxy is down, both routes are down. With pattern A, provider rescue is one of N alternatives across providers. Single-provider concentrates the operator-access dependency too.

## Mothership SPOF

Same as custom-agent: mothership lives on Fly, single-region, accepted trade. Differs only in that this implementation is structurally locked to Fly (vs. custom-agent which is portable in principle).

## Failure modes

| Failure | What happens |
|---|---|
| Fly regional outage | Mothership down, tenants down, customer impact total |
| Tenant machine crash | Fly auto-restarts based on restart policy |
| Tenant volume corruption | Restore from snapshot via Fly API |
| `FLY_API_TOKEN` compromised | Attacker has full control of all tenant machines. Mitigations: rotate token, audit-log every API call, restrict token scope (deploy token only) |
| Fly API rate-limited | Bound mothership concurrency in Oban; backoff + retry |
| Fly raises prices substantially | Migrate by building the custom-agent plan. Mothership-side abstractions stay; we add MachineAdapter underneath |

## Scale: how this holds up at 10k tenants

- Phoenix mothership doesn't change — same cluster setup.
- Fly Machines API rate limits: use Oban per-queue concurrency to bound API call rate.
- **Per-tenant cost is the constraint.** Fly performance-2x at $85/mo always-on, OR $10-25/mo with auto-stop on idle workloads.

| Tenants | Always-on | With auto-stop (idle workloads) |
|---|---|---|
| 100 | $8.5K/mo | $1-2.5K/mo |
| 1,000 | $85K/mo | $10-25K/mo |
| 10,000 | $850K/mo | $100-250K/mo |

**This is when you'd build the custom-agent plan and migrate.** The Tenants context already abstracts "provision/exec/snapshot/destroy" — adding a non-Fly adapter is mostly net-new code in adapters/, plus migration of existing tenants via the same destroy-and-recreate-with-snapshot flow.

The bet: Fly's pricing is acceptable through V1 and the first phase of paying customers. By the time it's not, we have validated revenue and operational experience to justify the rebuild.

## Migration path to custom-agent (when needed)

1. Define `MachineAdapter` behaviour around what `Fly.Machines` does today.
2. Implement the first non-Fly adapter (Hetzner, probably). ~300 LOC.
3. Build the agent + WSS layer (the things skipped in this implementation).
4. Migrate tenants by triggering the existing destroy-and-recreate flow with new provider as target.

Migration is bounded work. The current Phoenix-side code structure (Tenants context with explicit verbs) makes this clean.

## Milestones

### Phase 1: first paying tenant (~3 PRs, 2-3 weeks)

1. **Tenant runtime image** built and pushed to `registry.fly.io/gbrain-tenants:<version>`.
2. **`GBrain.Fly.Machines`** Elixir client around Fly's Machines API. ~400 LOC + tests.
3. **Tenants context updates.** `Tenants.provision/1` calls `Fly.Machines.create_machine/2`. Same for exec, snapshot, destroy.
4. **Backup/restore wiring.** Daily Oban job; weekly automated restore drill.
5. **Observability.** prom_ex + Loki + Grafana. Plus Fly's built-in surfaces integrated.
6. **Phoenix cluster.** 2 control-plane nodes, libcluster via DNSCluster.
7. **End-to-end smoke test.** Provision via UI; verify Fly Machine starts, gbrain doctor passes, snapshot succeeds, restore drill succeeds.

### Phase 2: scaling polish

8. **Auto-stop policy tuning.** Measure cold-start latency, decide `min_machines_running`.
9. **API retry + circuit breaker** for Fly transient errors.
10. **Disaster runbook** for mothership.

### Phase 3+: when we hit scale or constraint

11. **Reconciliation sweepers** for orphaned volumes, stuck-in-`:provisioning`.
12. **Audit log** of every Fly API call, indexed by tenant.
13. **PTY in admin LiveView** via `flyctl ssh console` API equivalent.

## Open decisions

- [ ] One Fly app for all tenants (`gbrain-tenants-staging`) vs. one app per tenant. Recommend one app, many machines — cheaper, faster provision, `.flycast` private DNS works cleanly.
- [ ] Auto-stop policy default: probably `min_machines_running = 0` for prototype phase; tune later.
- [ ] Backup retention. Fly's snapshot pricing per GB-month determines this; default `--keep-daily 7 --keep-weekly 4 --keep-monthly 6` equivalent (we control retention via deleting old snapshots in our Oban worker).
- [ ] When does the migration to custom-agent become worth it? Probably 1k+ tenants with >50%-active workloads, OR a customer that requires non-Fly compute, OR a Fly pricing change we can't tolerate.
