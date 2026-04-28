defmodule GBrain.Repo.Migrations.AddAgentEventToOpenclawMessages do
  use Ecto.Migration

  @moduledoc """
  Extends the chat-stream table with the columns needed to carry agent
  reasoning events alongside human messages.

  A brain run (one openclaw `agent` invocation) emits a sequence of
  events — tool calls, intermediate thoughts, status transitions —
  that the operator UI surfaces inline as a collapsible "what the
  brain is doing" trail. Persisting them as rows in the same table as
  user/assistant/system messages means refresh + multi-viewer fan-out
  fall out for free: same load query, same broadcast topic.

  Two new columns:

    * `run_id` — string, nullable. Groups events emitted during one
      agent run. NULL for non-agent_event roles. Indexed alongside
      brain_id so the chat render can fetch "events for this run."
    * `meta` — jsonb, default `{}`, never null. Carries the
      AgentEvent kind + agent-specific payload (tool name, tool args
      summary, etc.). Empty for non-agent_event roles.

  No DB-level role enum constraint to alter — the column is plain
  string and `:agent_event` is added at the Elixir Ecto.Enum layer.
  """

  def change do
    alter table(:openclaw_messages) do
      add :run_id, :string
      add :meta, :map, default: %{}, null: false
    end

    create index(:openclaw_messages, [:brain_id, :run_id])
  end
end
