defmodule GBrain.Agents.OpenClaw do
  @moduledoc """
  Production adapter for `GBrain.Agent` — talks to the openclaw
  runtime inside a brain's harness.

  **Skeleton today.** The live chat path is still
  `GBrain.Harnesses.send_message/4`; this adapter is not yet wired in.
  All callbacks return `{:error, :not_implemented}` (or `:ok` /
  `:starting` where the contract requires it) so the behaviour
  type-checks and the boundary has a production-named home for
  Step 5+ to expand into.

  When fleshed out (in the LiveView rewire PR), this module will:

  1. Convert the `turn_context` into the shape openclaw expects —
     system prompt + recent text-message events + brain identity.
  2. Call into the existing `GBrain.Harnesses.OpenClaw.GBrainCall`
     HTTP+JWT layer (or a new streaming endpoint on the gateway) to
     start a turn against the brain's session.
  3. Broadcast streaming events back on `GBrain.Agent.brain_topic/1`
     as claw emits them — `:turn_token`, `:turn_done`,
     `:turn_action_request`, `:turn_error`.
  4. Resolve approvals back into the exec-approval channel claw
     already speaks, tagged by `action_id`.

  Health checks reuse the existing `GBrain.Harnesses.get_health/1`
  derivation once wiring lands; today the skeleton returns
  `:starting` to signal "I'm here but not ready."
  """

  @behaviour GBrain.Agent

  @impl true
  def start_turn(_brain, _context), do: {:error, :not_implemented}

  @impl true
  def cancel_turn(_brain, _turn_ref), do: :ok

  @impl true
  def resolve_action(_brain, _action_id, _choice), do: {:error, :not_implemented}

  @impl true
  def health(%GBrain.Harnesses.Harness{} = brain) do
    case GBrain.Harnesses.derive_status(brain) do
      :ready -> :healthy
      :booting -> :starting
      :provisioning -> :starting
      :pending -> :starting
      _ -> :down
    end
  end

  def health(_), do: :starting
end
