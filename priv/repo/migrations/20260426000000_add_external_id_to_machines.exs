defmodule GBrain.Repo.Migrations.AddExternalIdToMachines do
  use Ecto.Migration

  @moduledoc """
  Persist the adapter-returned external id on `machines`. Previously
  we re-derived it from `brain.id` for Docker (wrong — Docker adapter
  prefixes container names with `gbrain-`) and read it from
  `machine_fly_details.fly_machine_id` for Fly. One field on machines,
  set during provisioning by `Brains.provision/1`, removes the per-adapter
  branching.
  """

  def change do
    alter table(:machines) do
      add :external_id, :string
    end

    create index(:machines, [:external_id])
  end
end
