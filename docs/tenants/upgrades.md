# Upgrades

How tenant containers pick up new runtime image changes — a new `gbrain` binary, a new `openclaw` build, a new supervised process — without touching user data on the volume.

For the tenant data model see [README.md](README.md). For the two-plane split see [../architecture.md](../architecture.md).

## One source of truth

`GStack.Infra.GBrain.@gbrain_version` (`lib/gstack/infra/gbrain.ex:27`) is the version string the control plane expects tenants to be running. **Bump it when the runtime image changes in a way tenants need to pick up.** Everything else flows from this number.

```elixir
@gbrain_version "1"

def current_version, do: @gbrain_version
```

No external version registry, no image digest chase, no separate release-tracking table. One `@` attribute, recompiled into the binary.

## Stamped at provision time

Every tenant carries a `gbrain_ref` column that records the version string active when its container was last provisioned (or upgraded). `Tenants.complete_provisioning/2` stamps it via the private `stamp_gbrain_ref/1` helper:

```elixir
def complete_provisioning(%Tenant{} = tenant, attrs),
  do: transition(tenant, :ready_for_onboarding, stamp_gbrain_ref(attrs))
```

Callers can override with an explicit `gbrain_ref` in the attrs map (useful in tests); otherwise it defaults to `GBrain.current_version/0`.

## Stale detection

`Tenants.stale_for_upgrade/0` returns the upgrade queue — tenants whose `gbrain_ref` is behind `current_version/0` AND whose `status` is in `@upgradable_statuses` (`:ready_for_onboarding`, `:running`, `:degraded`). A suspended or archived tenant is never in the queue; a pending or provisioning one isn't either.

```elixir
def stale_for_upgrade do
  version = GBrain.current_version()
  from(t in Tenant,
    where: t.status in @upgradable_statuses and t.gbrain_ref != ^version,
    ...
  ) |> Repo.all()
end
```

## Boot-time sweeper

`GStack.Application.start/2` fires an `upgrade_sweeper` Task once at boot (unless disabled via `:upgrade_sweeper_on_boot, false` — turned off in tests). The sweeper calls `Tenants.enqueue_stale_upgrades/0`, which inserts one `UpgradeJob` per stale tenant into Oban.

```elixir
def enqueue_stale_upgrades do
  for t <- stale_for_upgrade() do
    %{tenant_id: t.id} |> GStack.Workers.UpgradeJob.new() |> Oban.insert()
  end
  :ok
end
```

Bumping `@gbrain_version`, recompiling, and deploying is how devs say "roll this out to everyone." No admin UI, no manual push. Restart the control plane and the tenants catch up in the background.

## Upgrade flow

```
UpgradeJob (tenant_id)
  └─► Tenants.upgrade_container/1
        ├─► GBrain.upgrade_to_current/3
        │     ├─► adapter.destroy_machine(old_id)
        │     ├─► adapter.create_machine(slug, image: ..., env: ...)  ← same slug → same volume
        │     └─► wait_for_healthy (gbrain doctor --fast --json)
        └─► persist {machine_id, host, port, gbrain_ref: current_version}
```

The key move: **the volume is addressed by slug, not by machine id.** Destroying the machine and creating a new one under the same slug reattaches the same `/data` volume. The user's pglite, pages, embeddings, and openclaw history ride through untouched.

## Volume-safety contract — enforced in three layers

User data must survive upgrades. This is a product contract, not a nice-to-have. Defense in depth:

1. **Code.** `GBrain.upgrade_to_current/3` destroys the *machine* and never the *volume*. Compare against `GBrain.teardown/3`, which takes both ids and explicitly wipes both. The signature difference is the contract.

2. **Docs.** `GStack.Tenants.Volume` (`lib/gstack/tenants/volume.ex`) is policy-as-code: it lists user-data paths (`/data/.gbrain/brain.pglite`, `/data/.gbrain/pages`, `/data/.gbrain/embeddings`, `/data/.openclaw/history`) separately from managed-config paths (`auth-profiles.json`, `config.json`, `mcp.json`). Any code that touches `/data` should reference this module rather than hardcoding paths.

3. **Tests.** `test/gstack/tenants_test.exs` has a guard test: "never destroys the volume — user data must survive upgrade." It instruments a stub adapter to record calls and asserts `destroy_volume` is never invoked during `upgrade_container/1`. If a future change accidentally wires `teardown` into the upgrade path, this test fails.

## Wiping is a separate, named operation

When we *do* need to wipe a tenant's brain state — corrupted pglite, support request, a feature that re-derives everything — it goes through `Tenants.reset_brain/1`, not through upgrade. That function:

- Is the only code path allowed to delete under `Volume.user_data_paths/0`.
- Logs at `warn` level with a caller-supplied reason.
- Restarts the container after the wipe so the entrypoint can re-init.
- Is tested to confirm it never calls `destroy_volume` either — the volume stays; only the files on it change.

The split matters: "upgrade never wipes" and "wipe is explicit and loud" are two independent guarantees. Running the two operations through one generic function would let a bug in one surface as data loss in the other.

## Stub-grade caveats

Today's upgrade flow is destroy-then-create against the same volume. Honest limitations:

- **No blue/green.** The old machine is gone before the new one is healthy. A failed image means downtime until the sweeper retries or a human intervenes.
- **No rollback.** If `@gbrain_version` gets bumped to a broken image and deployed, every tenant takes the bad image in sequence. The fix is to bump again to a known-good version and redeploy.
- **No backup before upgrade.** We rely on the volume-safety contract. If a future image change requires a migration step that could corrupt data, that image needs to own its own backup/restore before the sweeper touches production.
- **Single-region.** Upgrade runs wherever the control plane runs. Once we're multi-region (see [topology.md](topology.md)), the sweeper either runs per-region or learns to talk to remote machine APIs.

None of this is infrastructure debt to apologize for — it's the right scope for the current team size. The contract that matters (user data survives) is already locked in by the three-layer defense above.

## Inspecting and driving upgrades by hand

Until an admin UI exists, use iex:

```elixir
# Who's behind?
GStack.Tenants.stale_for_upgrade() |> Enum.map(& &1.slug)

# Kick off upgrades for everyone stale (same call the boot sweeper uses).
GStack.Tenants.enqueue_stale_upgrades()

# Upgrade one tenant synchronously (bypasses Oban).
tenant = GStack.Tenants.get_by_slug("example")
GStack.Tenants.upgrade_container(tenant)

# Platform's view of a tenant's machine.
GStack.Infra.GBrain.status(tenant.machine_id)

# Wipe a tenant's brain state. Loud on purpose.
GStack.Tenants.reset_brain(tenant, reason: "support ticket #42")
```

An admin LiveView at `/admin/tenants` would be a thin render over `Tenants.list/0` + these functions. No new abstractions needed — the primitives are already the right shape.
