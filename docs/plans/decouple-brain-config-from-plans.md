# Plan: decouple brain runtime config from plan files

**Status:** direction decided 2026-05-19. Not yet scoped to a sprint. Captured here so the design intent doesn't evaporate.

## The problem

`priv/plans/<plan_id>/plan.md` files are doing two jobs today:

1. **Templates** for entitlement + Stripe checkout creation (price, lookup_key, copy, marketing image, allowance_cents).
2. **Runtime configuration** for existing brains (docker image, fly size, memory_mb, volume_gb).

Conflating those means: if you edit a plan file's `docker.image` or `fly.size`, every existing brain on that plan silently retargets on its next restart. That can be a feature (single PR rolls a runtime patch to the whole fleet) or a footgun (someone bumps the image tag for testing and accidentally restarts a tenant onto it). The signal-to-noise is poor either way — the entitlement gives no indication that its runtime profile just changed under it.

## The design intent

Brains should be **self-describing via their entitlement**. Plans become creation-time templates only:

- At signup / upgrade, the plan file is read once to populate the Stripe checkout session AND to snapshot runtime config onto a new entitlement row.
- After that, the entitlement carries everything runtime-relevant. The plan file is no longer consulted for that brain.
- Editing a plan file affects new entitlements; existing ones stay where they were until you deliberately propagate (a fleet-upgrade operation).

This matches what's already done for `allowance_cents` — that field has been snapshotted on `entitlements` since the credits work landed. Just extend the same pattern to the rest.

## What moves

| Plan file field | Where it goes | Notes |
|---|---|---|
| `inference.allowance_cents` | `entitlements.allowance_cents` | **Already done.** Reference pattern. |
| `docker.image` | `entitlements.docker_image` (source of truth) + `machines.image_ref` (cache of what we actually launched) | Two columns, two roles. Existing `image_ref` stays — it's the snapshot of what Fly/Docker is currently running. New `entitlements.docker_image` is what the customer is entitled to. Drift = upgrade pending. |
| `fly.size` | `entitlements.fly_size` + `machines.fly_size` (cache) | Same two-row pattern. |
| `fly.memory_mb` | `entitlements.memory_mb` + `machines.memory_mb` (cache) | Same. |
| `fly.volume_gb` | `entitlements.volume_gb` + `machines.volume_gb` (cache) | Same. Even though Docker dev doesn't honor volume size today (see `lib/gbrain/infra/adapters/docker.ex`), the entitlement should carry the customer's contracted size. |
| `stripe.lookup_key` / `price_cents` | stays in plan file | One-shot at checkout creation; nothing reads it afterward. |
| `name` / `description` / `image` (marketing) | stays in plan file | Surface on the upgrade page only. |

## Architecture: source of truth vs cache

| Question | Read from |
|---|---|
| "What is this brain entitled to?" | `entitlements` |
| "What is this brain currently running with?" | `machines` (+ `fly_detail`) |
| "Is there drift?" | diff `entitlements` ↔ `machines` |

The cache exists because fleet-scale operations (`Fleet.Upgrades`, `Fleet.Drift`) need fast SQL queries — "which brains are still on the old runtime image" should be a single `WHERE` clause, not N round-trips to Fly's Machines API. We already do this for `image_ref`; this extends the pattern to size/memory/volume.

UI surfaces follow the same split:

- Workspace ("your brain has X memory") reads from `entitlements` — what you paid for.
- Ministry ("brain 47 is running with X memory") reads from `machines` — what's actually deployed.
- A drift alert ("brain 47 entitled to 8GB, machine has 4GB — fleet upgrade overdue") reads both.

## Migration plan

Roughly four phases. Each shippable independently.

### Phase 1 — Schema additions, dual-read

1. Migration: add `docker_image`, `fly_size`, `memory_mb`, `volume_gb` columns to `entitlements`. All nullable to start.
2. Migration: add the same `fly_size`, `memory_mb`, `volume_gb` columns to `machines` (alongside the existing `image_ref`). All nullable.
3. Provisioner change: when a new entitlement is created (via `Harnesses.attach_entitlement/2` or the Stripe webhook path), snapshot the plan's runtime fields onto it. New brains start carrying their own runtime config.
4. New `entitlements_test.exs` cases asserting snapshot happens at creation.

Existing entitlements stay with `nil` runtime fields. The plan resolver (`Harnesses.resolve_plan_for_harness/1`) keeps working as the fallback path.

### Phase 2 — Backfill

5. One-shot mix task `mix gbrain.entitlements.backfill_runtime_config` (idempotent — only writes nil columns) that reads each entitlement's `plan_id`, looks up the plan file, and stamps the runtime fields. Run on staging first, then prod. Legacy `plan_id: nil` rows get the `"explorer"` default (same as the resolver fallback today).

### Phase 3 — Switch reads to entitlement

6. Provisioner (`build_spec/4` in `lib/gbrain/harnesses.ex`) switches from `plan.fly.size` / `plan.fly.memory_mb` etc. to reading the entitlement directly.
7. `Fleet` operations that key off plan attrs switch to entitlement attrs.
8. UI surfaces: workspace shows entitlement values; ministry shows machine values; the existing `image_ref`-style pattern extends to size/memory/volume.

### Phase 4 — Drift detection

9. New Oban worker `GBrain.Workers.DriftCheck` running daily: scan `entitlements` ↔ `machines` for any field divergence, emit Sentry breadcrumb + an entry in a new ministry surface (`/ministry/drift`). Surfaces "this brain owes a fleet-upgrade."
10. `mix gbrain.fleet.drift` task for ad-hoc audits between scheduled runs.

## What stays exactly the same

- Plan files keep their current shape and location. The frontmatter fields above stay readable; they just aren't load-bearing for existing brains anymore.
- The `Plans.get/1` API stays — used at signup, on the upgrade page, in promo redemption, and in the Stripe checkout-session builder.
- `MachineAdapter` behaviour is unchanged. The Docker adapter changes from `lib/gbrain/infra/adapters/docker.ex` already honor `size:` / `memory_mb:` from opts, regardless of where the provisioner sourced them.

## Open questions

- **Where does drift trigger an action?** A drift alert is information; the operator decides whether to upgrade. Out of scope here; tracked separately if fleet-resize ever becomes a real workflow.
- **Multi-tier upgrades.** If you change a brain's plan_id (upgrade from explorer to a hypothetical "scholar" tier), the entitlement should pick up the new runtime config. Probably a `mix gbrain.entitlements.repoint` task that re-snapshots from a given plan, run as part of the upgrade flow.
- **Legacy `plan_id: nil` entitlements** (today: ents 42, 43 on staging). After backfill they'll have full runtime config in their own columns; the nil plan_id becomes purely cosmetic. Decision: backfill `plan_id = "explorer"` on these as part of the migration, or leave nil and accept the cosmetic gap? Leaning toward backfilling for analytics consistency.

## Why not just ask Fly/Docker?

Considered. Trade-offs:

- **API-on-demand:** clean source of truth, no schema, no drift maintenance.
- **Cache on `machines`:** fast SQL for fleet ops, drift detection becomes a query diff, UI doesn't need Fly's API alive to render.

We already pay the cache tax for `image_ref` and it earns its keep on every fleet upgrade. Extending the pattern to resource specs is consistent. If you don't see yourself ever doing a bulk-resize the way we've done bulk runtime-image upgrades, then API-on-demand becomes defensible — but the cost of being wrong about that is "we shipped a worse fleet-resize tool than we needed to," so caching is the safer call.

## Reference for whoever picks this up

Files most affected:

- `lib/gbrain/harnesses/entitlement.ex` — schema + changeset
- `lib/gbrain/machines/machine.ex` — schema + changeset
- `priv/repo/migrations/<new>_add_runtime_config_to_entitlements.exs`
- `priv/repo/migrations/<new>_add_runtime_config_to_machines.exs`
- `lib/gbrain/harnesses.ex` — `build_spec/4`, `resolve_plan_for_harness/1`
- `lib/gbrain/fleet.ex` — anywhere that reads `Plans.get(plan_id)` for runtime decisions
- `lib/gbrain_web/live/workspace/account_live.ex` — surface plan vs entitlement values cleanly
- `lib/gbrain/workers/drift_check.ex` (new)
- `test/gbrain/harnesses/entitlement_test.exs` — snapshot-on-create assertions
- `test/gbrain/workers/drift_check_test.exs` (new)
