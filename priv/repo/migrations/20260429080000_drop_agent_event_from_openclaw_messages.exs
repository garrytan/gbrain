defmodule GBrain.Repo.Migrations.DropAgentEventFromOpenclawMessages do
  use Ecto.Migration

  @moduledoc """
  Drops the agent-event apparatus from `openclaw_messages`.

  We pulled the SessionSubscriber-driven step trail because it didn't
  scale (docker-only path; replacement plan in
  docs/plans/runtime-trace-stream.md). That left two unused columns
  (`run_id`, `meta`) and a chat role (`:agent_event`) with no producer
  or consumer. This migration deletes the abandoned rows and removes
  the columns + index so nothing dangles.

  Down recreates the columns + index for completeness, but the
  underlying row data isn't restorable — the abandoned rows are gone
  forever. That's the right call: keeping them would let a future
  consumer re-render stale "Reading example.com" lines from a long-
  dead run.
  """

  def up do
    execute("DELETE FROM openclaw_messages WHERE role = 'agent_event'")

    drop_if_exists index(:openclaw_messages, [:brain_id, :run_id])

    alter table(:openclaw_messages) do
      remove :run_id
      remove :meta
    end
  end

  def down do
    alter table(:openclaw_messages) do
      add :run_id, :string
      add :meta, :map, default: %{}, null: false
    end

    create index(:openclaw_messages, [:brain_id, :run_id])
  end
end
