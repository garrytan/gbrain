defmodule GBrain.Repo.Migrations.DropRuntimeLayoutFromMachines do
  use Ecto.Migration

  @moduledoc """
  Forward-roll the v2 substrate revert.

  Migration 20260527160000_add_runtime_layout_to_machines (added by
  PR #301 — "fix(runtime): stop guessing brain state") landed on
  production. The PR that owned it is being reverted in this revert
  branch, so the schema field on `GBrain.Machines.Machine` is also gone.

  History is append-only. Rather than removing the add migration from
  the codebase (which would leave prod's `machines.runtime_layout`
  column dormant + unreferenced, a slow-burning trap for the next
  schema change), we add a forward migration that drops the column
  cleanly. After this lands and migrates:

    * test DB: add (20260527160000) runs, then this drop runs → no column
    * prod: add was already applied; this drop runs on next deploy → no column

  Reversible — `down` adds the column back, so if v2 substrate ever
  un-parks (the `v2-substrate-on-ice` branch), it can roll forward
  without conflict.
  """

  def change do
    alter table(:machines) do
      remove :runtime_layout, :string
    end
  end
end
