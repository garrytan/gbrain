defmodule GBrain.Repo.Migrations.AddMachineImageRef do
  use Ecto.Migration

  def change do
    # The runtime image the machine was created with — frozen at
    # create time, refreshed on `recreate_machine`. `Fleet.Drift`
    # compares this to the plan's pinned image to detect drift across
    # the fleet. Nullable so existing rows (provisioned before this
    # migration) get a backfill-by-degree (each `recreate_machine`
    # writes it, no migration backfill needed).
    alter table(:machines) do
      add :image_ref, :string
    end
  end
end
