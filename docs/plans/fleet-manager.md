# Plan: Fleet manager

**Status:** designing 2026-05-12. Cross-ref: [docs/healthcheck.md](../healthcheck.md), [docs/architecture.md](../architecture.md), [docs/brain-failure-modes.md](../brain-failure-modes.md), [docs/harness-failure-modes.md](../harness-failure-modes.md).

## What we're solving

> The name of the game is spinning up machines, understanding what
> they're running, applying upgrades if they need them (manually
> and/or automatically), running backups & restorations. It's a
> platform for highly managed agents.

That's the product. Today the runtime side of that promise is
mostly observation:

| Capability | State |
|---|---|
| Probe alive/dead (L1 + L2) | ✅ `HealthMonitor` + `HealthDerivation`, 30s tick |
| Provision | ✅ `Workers.ProvisionHarness` |
| Destroy | ✅ `Workers.DeleteHarness` |
| Recovery actions | ⚠️ Mix tasks only — manual operator escape hatches |
| Automatic recovery loop | ❌ Nothing |
| Drift detection (machine image vs plan pin) | ❌ Nothing |
| Rolling upgrades | ❌ Plan bumps roll to *new* tenants only; existing tenants stay on the digest they were born with |
| Cross-fleet visibility | ❌ No aggregated view; per-row pills only |
| Blast-radius controls | ⚠️ Ad-hoc rate limits; nothing for concurrent provision/upgrade caps |
| Backups | ⚠️ Implicit — Fly snapshots volumes daily, no operator surface; we can't *list* snapshots, take an ad-hoc one, or know which tenant has which restore points |
| Restore | ❌ Nothing — no path from "show me a tenant's snapshots" to "create a new machine attached to that snapshot's clone" |

The two harnesses on staging that sat Unreachable for 4 days before the May 12 IPv6 fix are the cleanest illustration: a real fleet manager would have probed harder, attempted restart, escalated to a human. Ours kept showing a bad pill.

We're not going to:
- Adopt Kubernetes or a stock cluster-orchestrator. The Fly + Docker adapters stay; this layers convergence/recovery on top of them.
- Build alerting infra (PagerDuty/Opsgenie integrations). The mothership emits events; a downstream operator can subscribe. Out of scope for now.
- Add multi-region failover. Single-region staging/prod for v1.

## The shape

Five phases, each shippable on its own. Each phase ends with a smoke that proves the new capability works against staging.

### Phase 1 — Adaptive probe cadence

**Why first:** zero invasiveness to the existing data model, instantly reduces recovery latency.

`HealthMonitor` today probes every machine every 30s regardless of state. Replace `@tick_interval` per-machine with a function of current derived status:

| Status | Next tick |
|---|---|
| `:unreachable` | 5s |
| `:starting` | 10s |
| `:degraded` | 10s |
| `:healthy` / `:running` | 30s |
| `:unknown` | 30s |

`HealthMonitor.do_tick` schedules `Process.send_after(self(), {:probe_one, target}, …)` per machine instead of one whole-fleet `:tick`. A failing machine gets visited 6× more often without flooding the fleet.

**Tests:** assert per-machine `Process.send_after` interval matches the table for each status. Pure logic — no real network.

**Phase smoke:** seed an unreachable harness on staging, observe the recovery probe cadence in the events feed.

### Phase 2 — Recovery action ladder

A new `GBrain.Fleet.Recovery` GenServer subscribes to HealthMonitor transitions. When a machine accumulates `:unreachable` for ≥ `N` consecutive probes (≈30s @ 5s cadence), it walks an action ladder per attempt count:

| Attempt | Action | Cooldown |
|---|---|---|
| 1 | `fly machine restart` (lightweight) | 60s |
| 2 | `recreate_machine` (existing path — new machine, same volume) | 5 min |
| 3 | `recreate_machine` again | 30 min |
| 4+ | Stop attempting, emit `:fleet_recovery_exhausted` event, surface in ministry | manual |

Each attempt persists a row in a new `machine_recovery_attempts` table: `(machine_id, attempt_count, action, started_at, finished_at, result, reason)`. Used by the cooldown gate AND surfaced as audit log.

**Tests:** state-machine tests on the action ladder pure logic. Real-recovery exercised by the smoke.

**Phase smoke:** kill a tenant's openclaw process (or `fly machine stop`), watch the mothership restart it within ~75s.

### Phase 3 — Drift detection

#### What we got wrong before, and the fix

Earlier framing of this phase assumed `machines.image_ref` was the source of truth — "compare what we recorded against what the plan asks for." That broke the day we re-published `registry.fly.io/gbrain-runtime-openclaw:latest` with the desktop-skills trim (2026-05-19): every machine row still said `image_ref = ":latest"` because the tag is mutable, but the *actual bytes* running on each machine differed by whatever `:latest` resolved to at provision time. Same DB value, different containers. The DB had drifted from reality without changing a column.

The principle that falls out: **the database is an index. The platform is the source of truth.** The mothership's `machines` table is a pointer to "where the truth lives" (Fly app name, machine id); it should not pretend to mirror live container state.

#### Platform-side facts (already exposed)

Both adapters surface `image_digest` in `inspect_machine/2` as of `c9f7b84`:

| Adapter | `image_ref` (requested)       | `image_digest` (actual) |
|---|---|---|
| Fly    | `config.image` string         | `image_ref.digest` (`sha256:…`) |
| Docker | `Config.Image` string         | top-level `Image` (`sha256:…`) |

So a "what is this machine running RIGHT NOW" query is a single platform round-trip away. Drift = `image_digest` of two machines that asked for the same `image_ref` disagree.

#### Historical-facts table (new)

A `machine_image_observations` table records what we saw, when. Each row is an immutable fact, not mutable state:

```
machine_image_observations
  id                 bigserial pk
  machine_id         bigint  fk → machines(id) on_delete: :delete_all
  image_ref          text     -- what the machine asked for ("…:latest")
  image_digest       text     -- what the platform reported ("sha256:…")
  observed_at        utc_datetime_usec
  observed_by        text     -- "provision" | "periodic" | "operator"
  index (machine_id, observed_at desc)
```

`machines.current_image_observation_id` is an optional FK → most-recent observation for fast reads. Updated on every successful insert.

Three writers:

1. **`Workers.ProvisionHarness`** — on completion, query `Machines.inspect_machine/1`, insert observation. The machine starts life with one observation tied to the digest it actually booted with.
2. **`Workers.ObserveFleetImages`** — periodic (every 6h, Oban Cron). Iterates running machines; for each, queries the platform and inserts a fresh observation. Used to detect "Fly auto-restarted and pulled a different image" or "operator did something out of band."
3. **`mix gbrain.fleet.observe HARNESS=<id>`** — operator on-demand poke.

A check at probe time isn't required — the periodic worker keeps observations fresh enough. The platform query is still authoritative; the table is an audit trail + fast-read cache.

#### Drift definition

For a machine: "drift" = `current_observation.image_digest` ≠ the most-recent digest produced by `mix gbrain.runtime.publish` for its plan's `docker.image` repository.

We don't trust `:latest` for this comparison either — we resolve the registry's current digest at query time via `docker manifest inspect registry.fly.io/<repo>:latest`. Three values then exist per harness:

| Source | Field | What it means |
|---|---|---|
| Plan file | `plan.docker.image` | What we want this tier to run (intent) |
| Registry | `<image>@<digest>` | What `:latest` resolves to *right now* |
| Observations | `image_digest` | What the machine was last seen running |

Drift surfaces only the gap between observed and registry-current. The plan field is for the UI label.

#### Operator surfaces

Two mix tasks land in this phase:

- **`mix gbrain.fleet.status`** — table: `harness | plan | observed digest | observed_at | registry-current digest | drift Y/N`. Reads from observations + queries registry; one row per running harness.
- **`mix gbrain.fleet.observe`** — force an observation now. Useful right after an upgrade or when investigating an alert.

UI follow-on: a `/ministry/fleet` page mirroring the table. Out of scope for the first cut.

#### Tests

- Unit: comparator handles tag-only refs, sha-pinned refs, registry-relative paths.
- Unit: pure observation-row builder from an `inspect_machine` snapshot.
- Integration: `Workers.ObserveFleetImages` iterates a stubbed adapter, writes observations, updates `current_image_observation_id`.

#### Phase smoke

Re-publish a runtime image with a no-op Dockerfile change so the digest moves. `mix gbrain.fleet.status` should flag every running machine as drifted on the next observation cycle (≤6h), without anything else changing on the machines themselves.

### Phase 4 — Rolling upgrades

Stale tenants (per phase 3) get reconciled to plan in waves:

| Wave | % of stale fleet | Smoke gate before next wave |
|---|---|---|
| 1 (canary) | 1 machine | 5 min @ healthy on the new image |
| 2 | 5% | 15 min @ healthy across wave |
| 3 | 25% | 30 min @ healthy across wave |
| 4 | rest | — |

Reconciliation uses the existing `recreate_machine` path. Volume sticks; only the container is rolled. A failed canary or wave rolls back by pinning the plan to the pre-bump sha (operator confirms in ministry UI).

Each wave's machines move through `:upgrading` lifecycle state — distinct from `:provisioning` and `:degraded` so the UI can show "rolling 23 machines" without confusing them with first-time provisions.

**Tests:** wave-selection logic + rollback decision logic, both pure.

**Phase smoke:** bump plan to a new sha that intentionally exits 1 immediately on boot. Confirm canary catches it and the rollout halts before wave 2.

### Phase 5 — Backups & restoration *(deferred — own plan)*

Carved out of this plan. Reason: backups need to work both inside and
outside Fly (we don't get to lock the platform's only data-durability
guarantee to one provider). That means the surface isn't "wrap Fly's
snapshot API" — it's "an adapter behaviour, with Fly being one
implementation and at least one provider-neutral option (volume tar to
object storage, or similar)." Big enough to merit its own design pass.

What this means for the rest of the plan: phases 1–4 and 6 ship
without touching backups. The product still has the *implicit* daily
Fly snapshot for tenants on Fly; we just don't expose, trigger, or
verify it yet. Restores in the interim are an operator-side flyctl
operation, documented in a runbook.

Sketch of what this phase 5 plan will need to address when it's its
own document:

- An adapter behaviour: `list_snapshots/1`, `snapshot_now/1`,
  `restore_to_new_machine/2`. Fly impl wraps the Fly snapshot API;
  Docker impl tars the volume contents to object storage. Both
  return `{snapshot_id, created_at, size_bytes}` so the operator
  surface doesn't care which path was used.
- A `machine_snapshots` table that records the operator-side view
  of snapshots regardless of which provider stored them.
- Restore validation: snapshot the original before restore so we
  can roll back if the restore boots into a worse state.
- Retention policy resolution (per-plan config).
- An operator UI that doesn't change based on provider.

### Phase 6 — Aggregated visibility + blast-radius

Ministry gets a fleet dashboard at `/ministry/fleet`:

- Counts by derived status (healthy / degraded / unreachable / starting / unknown / provisioning / upgrading), with deltas over 1h.
- Currently-in-flight upgrades + recovery attempts.
- Recently-exhausted recovery attempts (the page-this-human list).
- Per-tenant detail link to existing `mix gbrain.harness.info` style data.

Blast-radius caps configured in app config (not per-tenant for v1):

```elixir
config :gbrain, GBrain.Fleet,
  max_concurrent_provisioning: 20,
  max_concurrent_upgrading: 10,
  max_recovery_attempts_per_machine_per_hour: 6,
  max_recovery_attempts_per_org_per_hour: 30
```

`Fleet.Recovery` and the upgrade scheduler check these before kicking off work. Exceeded caps queue work, surface "queued: N waiting" in the ministry UI.

**Tests:** rate-limit logic, queue ordering.

**Phase smoke:** trigger 30 simultaneous "needs recovery" machines (force-stop a batch of staging tenants), observe at most 10 going into upgrade at once, queue drains correctly.

## Data model deltas

- `machine_recovery_attempts` table (phase 2). One row per attempt, indexed on `(machine_id, started_at)`.
- `machine_image_observations` table (phase 3). Immutable historical facts: what digest we saw on a machine at what time. Indexed on `(machine_id, observed_at desc)`. Detail above.
- `machines.current_image_observation_id` FK (phase 3) — pointer to most-recent observation for fast reads. Updated on every observation insert.
- `machines.status` enum gains `:upgrading` (phase 4) — already partially scoped per `docs/architecture.md`.
- `machines.image_ref` stays as-is — semantics are now "what we asked the adapter to use at provision time," not "what's running." Pair it with the observation row for ground truth.

## What this plan ISN'T addressing

These belong to follow-up plans, not this one:

- **Cost / usage telemetry.** Inference-token tracking exists; per-tenant cost rollup is its own initiative.
- **Multi-region.** Single-region for v1.
- **Custom recovery policies per plan tier.** Phase 2 uses one global ladder; tiered SLAs come later.
- **Tenant-side self-service recovery UI.** Phase 5 ministry dash only. Customer "restart my brain" button can come next.
- **Alerting integrations.** We emit events; downstream consumers do whatever they want with them.

## Open questions

1. **Where does `Fleet.Recovery` live in the supervision tree?** Probably sibling of `HealthMonitor` under `GBrain.Supervisor`. Restart strategy = `:permanent`, generous backoff.
2. **Recovery attempt persistence — Repo or ETS?** Repo, because we want audit and cross-process visibility from ministry. ETS adds nothing here.
3. **Wave selection deterministic or random?** Deterministic per-org-then-id ordering avoids surprising the same operator twice. Open.
4. **What's the migration story for the two pre-Memory-split staging harnesses?** Probably destroy + re-provision via the new path — they predate the unified `gbrain-machines-<target>` app. Phase 3 drift detection would flag them; phase 4 rolling-upgrade can't really fix them because the app namespace itself is wrong. Pre-flight script before phase 4 lands.

## Verification per phase

Each phase's "phase smoke" above is the verification. Roll-up:

- ✅ Phase 1 done when an unreachable harness is probed at 5s cadence, observable in the events feed.
- ✅ Phase 2 done when a stopped tenant auto-restarts within 75s end-to-end.
- ✅ Phase 3 done when bumping a plan flags existing tenants as drifted, no action taken.
- ✅ Phase 4 done when a broken canary halts a rollout before wave 2.
- Phase 5 deferred to its own plan (see header — backups need a provider-neutral adapter, not a Fly-only wrapper).
- ✅ Phase 6 done when 30 simultaneous failures queue cleanly under the configured cap.

## Files this plan would touch

**Created**
- `lib/gbrain/fleet.ex` (context — top-level public surface)
- `lib/gbrain/fleet/recovery.ex` (GenServer, the action ladder + attempts persistence)
- `lib/gbrain/fleet/drift.ex` (pure comparator: observation digest vs registry-current digest)
- `lib/gbrain/fleet/upgrades.ex` (wave selection, rollout state machine)
- `lib/gbrain/fleet/blast_radius.ex` (concurrent-op + per-org rate limits)
- `lib/gbrain/machines/image_observation.ex` (Ecto schema for the historical-facts table)
- `lib/gbrain/workers/observe_fleet_images.ex` (periodic platform-poke, Oban Cron entry)
- `lib/mix/tasks/gbrain.fleet.status.ex`, `lib/mix/tasks/gbrain.fleet.observe.ex`
- `priv/repo/migrations/<ts>_create_machine_recovery_attempts.exs`
- `priv/repo/migrations/<ts>_create_machine_image_observations.exs`
- `lib/gbrain_web/live/ministry/fleet_live.ex` (the dashboard)
- Plus tests for each module.

**Modified**
- `lib/gbrain/health_monitor.ex` — adaptive cadence in phase 1.
- `lib/gbrain/machines.ex` — `:upgrading` status atom in phase 4; `image_observations` reads.
- `lib/gbrain/workers/provision_harness.ex` — write an initial observation on completion.
- `lib/gbrain/application.ex` — supervise the new Fleet GenServers + Oban Cron entry.
- `lib/gbrain.ex` — boundary exports.
