defmodule GBrain.AgentEvent do
  @moduledoc """
  One activity event in a brain's chat stream — translated by the
  agent module from its native event shape into this normalized form.

  Agents (openclaw, hermes, future ones) speak different protocols
  and emit different event shapes. The chat UI must not need to know
  any of that — otherwise every new agent integration becomes a
  frontend project. The fix is this struct: a uniform value the
  per-agent translator produces and `Brains.record_agent_event/2`
  consumes.

  ## Fields

    * `:run_id` — groups events from one agent run together. Required
      so the chat UI can collapse N events into one expandable block
      per run. `nil` only for free-floating events that aren't tied
      to a run (rare; mostly status transitions).
    * `:kind` — what *kind* of activity this is. The chat UI uses it
      to pick visual treatment (icon, indent, opacity). See
      `t:kind/0`. Translators that don't recognize a native event
      type emit `:other` so the trail still ticks rather than silently
      dropping the event.
    * `:verb` — the one-line user-facing description ("Reading
      taxcolp.ccctcc.us", "Searching skills inventory"). Required.
      The translator owns the verb — it's the agent module's job to
      turn raw payloads into something a human reads.
    * `:meta` — agent-specific payload kept around for the expanded
      view (raw tool args, full result text, etc.). Opaque to the UI
      base layer; the renderer can dive in for richer treatments.

  ## What this struct is NOT

  Not a row, not a database concern. The recording side
  (`Brains.record_agent_event/2`) is responsible for writing it to
  whatever per-agent table is appropriate. This struct is the
  contract between agent translators and mothership; storage is on
  the other side of that contract.
  """

  @type kind ::
          :tool_call
          | :tool_result
          | :thought
          | :status
          | :other

  @type t :: %__MODULE__{
          run_id: String.t() | nil,
          kind: kind(),
          verb: String.t(),
          meta: map()
        }

  @kinds ~w(tool_call tool_result thought status other)a

  defstruct run_id: nil, kind: :other, verb: "", meta: %{}

  @doc "The full set of kinds the contract recognizes."
  @spec kinds() :: [kind()]
  def kinds, do: @kinds

  @doc """
  Build a new event with required fields, falling back to safe
  defaults. Translators use this when the source frame doesn't fit
  any other kind cleanly.
  """
  @spec new(keyword()) :: t()
  def new(attrs) do
    %__MODULE__{
      run_id: Keyword.get(attrs, :run_id),
      kind: Keyword.get(attrs, :kind, :other),
      verb: Keyword.get(attrs, :verb, "Working…"),
      meta: Keyword.get(attrs, :meta, %{})
    }
  end
end
