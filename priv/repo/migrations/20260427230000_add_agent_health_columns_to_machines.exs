defmodule GBrain.Repo.Migrations.AddAgentHealthColumnsToMachines do
  use Ecto.Migration

  @moduledoc """
  Adds the cached agent-health columns the sidebar reads on cold mount,
  before the first Phoenix.Presence diff lands. See
  `docs/plans/harness-health.md → Data model`.

  These columns are the **observed reality** axis. `machines.status`
  remains the **operator's intent** axis (lifecycle: pending →
  provisioning → running → …). The two compose at render time; one
  doesn't replace the other.

    * `last_agent_at` — most recent presence join or meta update.
    * `last_agent_status` — derived from presence + meta. `:ok` while
      the channel is healthy; `:degraded` when meta says
      `gateway_ok: false` despite the channel being up; `:unreachable`
      when presence shows `leave`; `:unknown` for never-seen rows.
    * `last_agent_latency_ms` — server_received_at_ms minus
      client_sent_at_ms from the most recent meta update. Useful as a
      per-brain trend, not as an absolute (clock skew is real).
    * `consecutive_failures` — counter for the future fault tree.
      Incremented when presence drops or meta says degraded; reset on
      a healthy join. Lives here so the fault-tree slice has the data
      it needs without a second migration.
  """

  def change do
    alter table(:machines) do
      add :last_agent_at, :utc_datetime_usec
      add :last_agent_status, :string
      add :last_agent_latency_ms, :integer
      add :consecutive_failures, :integer, default: 0, null: false
    end
  end
end
