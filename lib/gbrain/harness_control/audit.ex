defmodule GBrain.HarnessControl.Audit do
  @moduledoc """
  Audit hook for state-changing harness-control operations.

  Each call records a structured log line (and captures unexpected
  raises via Sentry when configured). A queryable
  `harness_control_audit` table can land later without changing
  capability call sites — the helper's signature is stable.

  Callers pass already-redacted payloads. Never write secret values
  here — by the time `Audit.record/4` runs, the payload should
  reference identifiers only.
  """

  require Logger

  alias GBrain.Harnesses.Harness
  alias GBrain.HarnessControl.Authorization

  @type op :: atom()

  @spec record(Harness.t(), Authorization.actor(), op(), map()) :: :ok
  def record(%Harness{id: harness_id}, actor, op, payload) when is_atom(op) and is_map(payload) do
    Logger.info("[harness_control] op=#{op}",
      harness_id: harness_id,
      actor: actor_tag(actor),
      payload: payload
    )

    :ok
  end

  defp actor_tag(:plugin), do: "plugin"
  defp actor_tag(:agent), do: "agent"
  defp actor_tag(:system), do: "system"
  defp actor_tag({:user, %{id: id}}), do: "user:#{id}"
  defp actor_tag(other), do: inspect(other)
end
