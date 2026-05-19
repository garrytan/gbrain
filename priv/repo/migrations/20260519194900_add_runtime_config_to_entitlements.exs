defmodule GBrain.Repo.Migrations.AddRuntimeConfigToEntitlements do
  use Ecto.Migration

  # Carry runtime config (docker image, fly size, memory, volume) on the
  # entitlement so the brain is self-describing — see
  # docs/plans/decouple-brain-config-from-plans.md. Today these live
  # only in `priv/plans/<id>/plan.md`; the provisioner re-reads the
  # file on every restart, so a plan edit silently retargets every
  # brain on that plan.
  #
  # All nullable to start. Backfill happens in a separate task
  # (`mix gbrain.entitlements.backfill_runtime_config`); readers will
  # fall back to the plan file when a column is nil.
  def change do
    alter table(:harness_entitlements) do
      add :docker_image, :string
      add :fly_size, :string
      add :memory_mb, :integer
      add :volume_gb, :integer
    end
  end
end
