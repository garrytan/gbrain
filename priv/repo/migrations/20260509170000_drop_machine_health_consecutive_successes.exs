defmodule GBrain.Repo.Migrations.DropMachineHealthConsecutiveSuccesses do
  @moduledoc """
  Recovery hysteresis is removed. With a 30s probe tick, single-tick
  flicker on `:degraded → :healthy` is a 30s aesthetic blip, not a
  signal anyone alarms on. The dual-counter machinery doesn't earn
  its keep at this cadence — drop the column and the logic.

  Degrade hysteresis stays (`consecutive_failures` is still here),
  because that one suppresses real false alarms on transient probe
  failures.
  """
  use Ecto.Migration

  def change do
    alter table(:machine_health) do
      remove :consecutive_successes, :integer, null: false, default: 0
    end
  end
end
