defmodule GBrain.Agent do
  @moduledoc """
  Facade over the agent runtime inside a brain's harness. Peer of
  `GBrain.Machines` (compute facade) — application code (contexts and
  LiveView) talks to this module, and the configured adapter handles
  the actual protocol with the runtime (claw today, hermes / custom
  tomorrow).

  See `docs/decisions/0001-brain-timeline-model.md` for the
  architectural placement.

  ## Lifecycle of a turn

      Agent.start_turn(brain, context)
          → {:ok, turn_ref}

      …events stream on Agent.brain_topic(brain) PubSub topic:
        {:turn_token, turn_ref, %{chunk: "…"}}
        {:turn_tool_progress, turn_ref, %{…}}        # future
        {:turn_action_request, turn_ref, %{action_id, prompt, …}}
        {:turn_done, turn_ref, %{final_text: "…"}}
        {:turn_error, turn_ref, reason}

      Agent.cancel_turn(brain, turn_ref) — best-effort.
      Agent.resolve_action(brain, action_id, choice) — feeds a pending
      tool-call resolution back into the runtime.

  The adapter is configured via `:gbrain, :agent_adapter`. Default is
  `GBrain.Agents.OpenClaw`; tests run against `GBrain.Agents.Fake`.
  """

  alias GBrain.Harnesses.Harness

  @type turn_ref :: binary()
  @type chunk :: String.t()

  @type turn_context :: %{
          required(:system_prompt) => String.t(),
          required(:history) => [struct()],
          required(:brain_name) => String.t(),
          required(:thread_id) => String.t() | nil,
          optional(any()) => any()
        }

  @callback start_turn(brain :: Harness.t(), context :: turn_context()) ::
              {:ok, turn_ref()} | {:error, term()}

  @callback cancel_turn(brain :: Harness.t(), turn_ref :: turn_ref()) :: :ok

  @callback resolve_action(
              brain :: Harness.t(),
              action_id :: binary(),
              choice :: :approve | :deny | term()
            ) :: :ok | {:error, term()}

  @callback health(brain :: Harness.t()) ::
              :healthy | :starting | :down | atom()

  # ── Dispatchers ────────────────────────────────────────────────

  @spec start_turn(Harness.t(), turn_context()) :: {:ok, turn_ref()} | {:error, term()}
  def start_turn(brain, context), do: adapter().start_turn(brain, context)

  @spec cancel_turn(Harness.t(), turn_ref()) :: :ok
  def cancel_turn(brain, ref), do: adapter().cancel_turn(brain, ref)

  @spec resolve_action(Harness.t(), binary(), term()) :: :ok | {:error, term()}
  def resolve_action(brain, action_id, choice),
    do: adapter().resolve_action(brain, action_id, choice)

  @spec health(Harness.t()) :: atom()
  def health(brain), do: adapter().health(brain)

  # ── PubSub topology ────────────────────────────────────────────

  @doc """
  Topic LiveView (and other observers) subscribe to for every event
  emitted by the agent for this brain. Per-brain, not per-turn — the
  turn_ref tags individual events so consumers can correlate.
  """
  @spec brain_topic(Harness.t()) :: String.t()
  def brain_topic(%Harness{id: id}), do: "brain:#{id}:agent"

  @doc """
  Broadcast helper for adapters. Wraps `Phoenix.PubSub.broadcast/3` so
  adapter code doesn't have to know which PubSub server to target.
  """
  @spec broadcast(Harness.t(), term()) :: :ok | {:error, term()}
  def broadcast(brain, message) do
    Phoenix.PubSub.broadcast(GBrain.PubSub, brain_topic(brain), message)
  end

  # ── Adapter selection ──────────────────────────────────────────

  defp adapter do
    Application.fetch_env!(:gbrain, :agent_adapter)
  end
end
