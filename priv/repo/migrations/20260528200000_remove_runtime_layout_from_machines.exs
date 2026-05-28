defmodule GBrain.Repo.Migrations.RemoveRuntimeLayoutFromMachines do
  use Ecto.Migration

  @moduledoc """
  Reverts the runtime_layout column added by the v2 three-user-model
  substrate (#277). That whole substrate is being rolled back from main;
  this migration removes the column the substrate added so production's
  schema matches the reverted code.

  Pairs with: 20260527160000_add_runtime_layout_to_machines.exs.
  """

  def up do
    alter table(:machines) do
      remove :runtime_layout
    end
  end

  def down do
    alter table(:machines) do
      add :runtime_layout, :string
    end
  end
end
