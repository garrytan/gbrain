defmodule GBrain.Repo.Migrations.AddMachineHealthStreaks do
  @moduledoc """
  Add `consecutive_successes` to `machine_health` so the monitor can
  enforce recovery hysteresis (N consecutive `:healthy` ticks before a
  `:degraded` machine flips back to `:healthy`).

  Pre-migration, the schema only carried `consecutive_failures` and
  recovery happened on the first good tick — single transient `:ok`
  between bad probes flapped the pill.
  """
  use Ecto.Migration

  def change do
    alter table(:machine_health) do
      add :consecutive_successes, :integer, null: false, default: 0
    end
  end
end
