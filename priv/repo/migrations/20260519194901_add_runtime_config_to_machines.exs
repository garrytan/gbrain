defmodule GBrain.Repo.Migrations.AddRuntimeConfigToMachines do
  use Ecto.Migration

  # Cache of the runtime config we actually launched the machine with.
  # `image_ref` already serves this role for the docker image; extend
  # the pattern to fly_size / memory_mb / volume_gb so `Fleet.Drift`
  # can detect entitlement-vs-machine divergence with a single SQL
  # diff instead of N Fly API roundtrips. See
  # docs/plans/decouple-brain-config-from-plans.md.
  def change do
    alter table(:machines) do
      add :fly_size, :string
      add :memory_mb, :integer
      add :volume_gb, :integer
    end
  end
end
