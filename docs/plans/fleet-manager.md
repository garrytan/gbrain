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
| Provision | ✅ `Workers.ProvisionMemory` / `.ProvisionHarness` |
| Destroy | ✅ `Workers.DeleteMemory` / `.DeleteHarness` |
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
| 4+ | Stop attempting, emit `:fleet_recovery_exhausted` event, surface in admin | manual |

Each attempt persists a row in a new `machine_recovery_attempts` table: `(machine_id, attempt_count, action, started_at, finished_at, result, reason)`. Used by the cooldown gate AND surfaced as audit log.

**Tests:** state-machine tests on the action ladder pure logic. Real-recovery exercised by the smoke.

**Phase smoke:** kill a tenant's openclaw process (or `fly machine stop`), watch the mothership restart it within ~75s.

### Phase 3 — Drift detection

Every machine knows what image it was created with (Fly stores the image ref on the machine). Compare against `plan.docker.image` at probe time. Surface drift on the admin and tenant detail pages.

Drift policy starts as **observe-only**: log the divergence, show a "stale image" badge in the UI. No automatic action — phase 4 makes it a controlled rollout.

**Tests:** unit tests on the comparator (semver-style image refs, sha-pinned refs, tag-only refs).

**Phase smoke:** bump a plan to a new sha, see existing tenants flagged "stale image" in the admin UI without anything actually changing on them.

### Phase 4 — Rolling upgrades

Stale tenants (per phase 3) get reconciled to plan in waves:

| Wave | % of stale fleet | Smoke gate before next wave |
|---|---|---|
| 1 (canary) | 1 machine | 5 min @ healthy on the new image |
| 2 | 5% | 15 min @ healthy across wave |
| 3 | 25% | 30 min @ healthy across wave |
| 4 | rest | — |

Reconciliation uses the existing `recreate_machine` path. Volume sticks; only the container is rolled. A failed canary or wave rolls back by pinning the plan to the pre-bump sha (operator confirms in admin UI).

Each wave's machines move through `:upgrading` lifecycle state — distinct from `:provisioning` and `:degraded` so the UI can show "rolling 23 machines" without confusing them with first-time provisions.

**Tests:** wave-selection logic + rollback decision logic, both pure.

**Phase smoke:** bump plan to a new sha that intentionally exits 1 immediately on boot. Confirm canary catches it and the rollout halts before wave 2.

### Phase 5 — Backups & restoration

The four named capabilities in the product framing are spin-up,
introspect, upgrade, *backup/restore*. Phase 5 makes the fourth real.

Fly snapshots tenant volumes automatically (daily, 5-day retention by
default). We do nothing with that today — no UI surface, no
ad-hoc-snapshot trigger, no restore path. A tenant who corrupts their
brain has no way to ask us for yesterday's data.

What this phase ships:

- **List snapshots per tenant.** `GBrain.Fleet.Backups.list/1` calls
  Fly's `/v1/apps/<app>/volumes/<volume_id>/snapshots` for a given
  machine, returns `[{snapshot_id, created_at, size_bytes, digest}]`.
- **Take an ad-hoc snapshot.** `Backups.snapshot_now/1` POSTs to
  Fly's snapshot endpoint. Tagged so the UI can distinguish operator-
  triggered from scheduled.
- **Restore to a new machine.** `Backups.restore_to_new_machine/2`
  takes `(brain_or_harness, snapshot_id)`, calls Fly to create a
  volume from the snapshot, then `recreate_machine` against that new
  volume. The original stays untouched until the restore is verified.
- **Retention policy.** Configured in `priv/plans/<id>/plan.md`
  frontmatter — `fly.snapshot_retention_days` per tier. Plan loader
  reconciles on machine create.
- **Operator surface.** Per-tenant page lists snapshots + has
  "Snapshot now" and "Restore from this one" controls. Admin gets a
  cross-fleet view of restore activity.

What this phase does NOT ship (separate plan if/when wanted):

- Cross-region snapshot replication (Fly's snapshots are
  region-pinned by default).
- Customer-facing restore UI inside the workspace (operator-only
  for v1 — restore is a heavy op).
- Continuous backup / point-in-time recovery (snapshots are
  per-day-ish; sub-day RPO is its own initiative).
- Backup-of-backup off-platform export.

**Tests:** Fly snapshot API client mocks; restore-flow state machine
pure logic; retention policy resolution from plan frontmatter.

**Phase smoke:** snapshot a staging brain, write a note into it,
restore from the snapshot, verify the note isn't there yet (proves
the restored machine boots from the older volume state).

### Phase 6 — Aggregated visibility + blast-radius

Admin gets a fleet dashboard at `/admin/fleet`:

- Counts by derived status (healthy / degraded / unreachable / starting / unknown / provisioning / upgrading), with deltas over 1h.
- Currently-in-flight upgrades + recovery attempts.
- Recently-exhausted recovery attempts (the page-this-human list).
- Per-tenant detail link to existing `mix gbrain.brain.info` style data.

Blast-radius caps configured in app config (not per-tenant for v1):

```elixir
config :gbrain, GBrain.Fleet,
  max_concurrent_provisioning: 20,
  max_concurrent_upgrading: 10,
  max_recovery_attempts_per_machine_per_hour: 6,
  max_recovery_attempts_per_org_per_hour: 30
```

`Fleet.Recovery` and the upgrade scheduler check these before kicking off work. Exceeded caps queue work, surface "queued: N waiting" in the admin UI.

**Tests:** rate-limit logic, queue ordering.

**Phase smoke:** trigger 30 simultaneous "needs recovery" machines (force-stop a batch of staging tenants), observe at most 10 going into upgrade at once, queue drains correctly.

## Data model deltas

- `machine_recovery_attempts` table (phase 2). One row per attempt, indexed on `(machine_id, started_at)`.
- `machines.status` enum gains `:upgrading` (phase 4) — already partially scoped per `docs/architecture.md`.
- No changes to `machines.image_ref` — already exists, just gets compared.

## What this plan ISN'T addressing

These belong to follow-up plans, not this one:

- **Cost / usage telemetry.** Inference-token tracking exists; per-tenant cost rollup is its own initiative.
- **Multi-region.** Single-region for v1.
- **Custom recovery policies per plan tier.** Phase 2 uses one global ladder; tiered SLAs come later.
- **Tenant-side self-service recovery UI.** Phase 5 admin dash only. Customer "restart my brain" button can come next.
- **Alerting integrations.** We emit events; downstream consumers do whatever they want with them.

## Open questions

1. **Where does `Fleet.Recovery` live in the supervision tree?** Probably sibling of `HealthMonitor` under `GBrain.Supervisor`. Restart strategy = `:permanent`, generous backoff.
2. **Recovery attempt persistence — Repo or ETS?** Repo, because we want audit and cross-process visibility from admin. ETS adds nothing here.
3. **Wave selection deterministic or random?** Deterministic per-org-then-id ordering avoids surprising the same operator twice. Open.
4. **What's the migration story for the two pre-Memory-split staging harnesses?** Probably destroy + re-provision via the new path — they predate the unified `gbrain-machines-<target>` app. Phase 3 drift detection would flag them; phase 4 rolling-upgrade can't really fix them because the app namespace itself is wrong. Pre-flight script before phase 4 lands.

## Verification per phase

Each phase's "phase smoke" above is the verification. Roll-up:

- ✅ Phase 1 done when an unreachable harness is probed at 5s cadence, observable in the events feed.
- ✅ Phase 2 done when a stopped tenant auto-restarts within 75s end-to-end.
- ✅ Phase 3 done when bumping a plan flags existing tenants as drifted, no action taken.
- ✅ Phase 4 done when a broken canary halts a rollout before wave 2.
- ✅ Phase 5 done when snapshot → restore round-trip surfaces a known-older state on the restored machine.
- ✅ Phase 6 done when 30 simultaneous failures queue cleanly under the configured cap.

## Files this plan would touch

**Created**
- `lib/gbrain/fleet.ex` (context — top-level public surface)
- `lib/gbrain/fleet/recovery.ex` (GenServer, the action ladder + attempts persistence)
- `lib/gbrain/fleet/drift.ex` (pure comparator: image_ref vs plan.docker.image)
- `lib/gbrain/fleet/upgrades.ex` (wave selection, rollout state machine)
- `lib/gbrain/fleet/backups.ex` (Fly snapshot list / trigger / restore-to-new-machine)
- `lib/gbrain/fleet/blast_radius.ex` (concurrent-op + per-org rate limits)
- `priv/repo/migrations/<ts>_create_machine_recovery_attempts.exs`
- `priv/repo/migrations/<ts>_create_machine_snapshots.exs` (id, fly_snapshot_id, taken_by, taken_at, size_bytes, retention_until)
- `lib/gbrain_web/live/admin/fleet_live.ex` (the dashboard)
- `lib/gbrain_web/live/admin/tenant_backups_live.ex` (per-tenant snapshot list + controls)
- Plus tests for each module.

**Modified**
- `lib/gbrain/health_monitor.ex` — adaptive cadence in phase 1.
- `lib/gbrain/machines.ex` — `:upgrading` status atom in phase 4.
- `lib/gbrain/application.ex` — supervise the new Fleet GenServers.
- `lib/gbrain.ex` — boundary exports.
