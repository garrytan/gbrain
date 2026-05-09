defmodule GBrain.Repo.Migrations.DropMachinesLastAgentColumns do
  @moduledoc """
  Phase 7.8b — drop the cached agent-health columns from `machines`.
  Replaced by the new `harness_health` table written by
  `GBrain.HealthMonitor`.

  Columns dropped:
    * last_agent_at
    * last_agent_status
    * last_agent_latency_ms
    * consecutive_failures

  Reversible (`def change`); `down/0` re-adds the columns as nullable
  for any tooling that wants to roll back. The data itself is gone
  either way — the new system writes to `harness_health` only.
  """
  use Ecto.Migration

  def change do
    alter table(:machines) do
      remove :last_agent_at, :utc_datetime_usec
      remove :last_agent_status, :string
      remove :last_agent_latency_ms, :integer
      remove :consecutive_failures, :integer, default: 0
    end
  end
end
