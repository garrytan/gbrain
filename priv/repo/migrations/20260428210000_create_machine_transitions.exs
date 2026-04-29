defmodule GBrain.Repo.Migrations.CreateMachineTransitions do
  use Ecto.Migration

  @moduledoc """
  Append-only log of every Machine.status transition. The Machine row
  shows the current state; this table answers "how did we get here
  and when?" — the question that today requires reading scattered
  Logger.info lines and inferring the timeline.

  Read by `mix gbrain.brain.info` and the brain detail page so an
  operator (or an LLM looking at the brain) can see "this brain went
  provisioning → running at 03:42, running → degraded at 03:53,
  degraded → running at 03:54" without grep'ing logs.

  Append-only: never updated, never deleted (until the parent machine
  is destroyed via on_delete cascade). Each row is one transition.
  """

  def change do
    create table(:machine_transitions) do
      add :machine_id, references(:machines, on_delete: :delete_all), null: false

      # The lifecycle status we moved from / to. nil `from_status` is
      # legitimate — the very first transition (pending → provisioning)
      # has no predecessor on a fresh row. Stored as strings; the
      # Lifecycle module casts to/from atoms so a future enum change
      # doesn't need a column type change.
      add :from_status, :string
      add :to_status, :string, null: false

      # Which module wrote this transition — `"Brains"`,
      # `"BrainAgentChannel"`, `"Workers.ProvisionBrain"`, etc.
      # Stored as a string so we can split a single writer across
      # modules without a schema migration.
      add :source, :string, null: false

      # Human-readable why-the-transition-fired. Optional. Examples:
      # "provision worker", "agent presence leave", "compute crash
      # detected by reaper". Used by mix gbrain.brain.info and the
      # brain detail page; keep concise.
      add :reason, :string

      # Free-form metadata for the writer's local context (e.g.
      # `%{"oban_job_id" => 1234}` or `%{"crash_count" => 3}`).
      # Indexed neither for query nor uniqueness — purely diagnostic.
      add :metadata, :map

      # Distinct from inserted_at because writers care about the
      # event's logical time, not the insert time. Defaults to "now"
      # on insert; a backfill job can stamp historical transitions.
      add :occurred_at, :utc_datetime_usec, null: false
    end

    create index(:machine_transitions, [:machine_id, :occurred_at])
  end
end
