defmodule GBrain.HealthRecovery do
  @moduledoc """
  Pure: given a derived health state + per-machine attempt counters,
  recommend a recovery action. The caller (`HealthMonitor`) decides
  whether to *execute* the recommendation; in V1 it logs only.

  Action atoms map to mothership-side functions:

    * `:none` — no action; status is acceptable (or below threshold).
    * `:restart_app` — `runtime_module.restart_app(machine)` —
      restart the workload inside the container without recreating.
    * `:restart_machine` — `adapter.restart_machine(machine_id, opts)` —
      restart the container/VM, preserving volume.
    * `:recreate_machine` — destroy + create a new machine on the
      same volume. More invasive; used after restarts haven't worked.
    * `:alert_operator` — give up on automatic recovery; let humans
      look at it.

  See `docs/healthcheck.md` ("Recovery actions") for the full table.
  """

  @type action ::
          :none | :restart_app | :restart_machine | :recreate_machine | :alert_operator

  @type input :: %{
          required(:status) => atom(),
          required(:layer) => :machine | :app | :both | nil,
          optional(:restart_app_attempts) => non_neg_integer(),
          optional(:restart_machine_attempts) => non_neg_integer()
        }

  @app_restart_budget 2
  @machine_restart_budget 2

  @doc """
  Recommend a recovery action. Pure function — no I/O, no DB.
  """
  @spec recommend(input()) :: action()
  def recommend(input) do
    input = normalize(input)

    cond do
      input.status in [:healthy, :starting] ->
        :none

      input.status == :unknown ->
        # No signal — don't act. Either the monitor itself is broken
        # or the platform API is down; humans need to investigate
        # before we throw automated actions at it.
        :none

      input.status in [:degraded, :unreachable] and input.layer == :app ->
        if input.restart_app_attempts >= @app_restart_budget,
          do: :alert_operator,
          else: :restart_app

      input.status in [:degraded, :unreachable] and input.layer == :machine ->
        if input.restart_machine_attempts >= @machine_restart_budget,
          do: :recreate_machine,
          else: :restart_machine

      input.status in [:degraded, :unreachable] and input.layer == :both ->
        # Both layers broken — go straight to operator. The combination
        # is unusual enough that automated escalation is risky.
        :alert_operator

      true ->
        :none
    end
  end

  defp normalize(input) do
    %{
      status: Map.get(input, :status, :unknown),
      layer: Map.get(input, :layer),
      restart_app_attempts: Map.get(input, :restart_app_attempts, 0),
      restart_machine_attempts: Map.get(input, :restart_machine_attempts, 0)
    }
  end
end
