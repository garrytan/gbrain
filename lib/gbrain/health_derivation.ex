defmodule GBrain.HealthDerivation do
  @moduledoc """
  Pure: combine the platform-owned L1 probe (machine alive) and the
  mothership-owned L2 probe (workload responding) into a single
  derived status, applying hysteresis from prior state.

  This is the **only** place the rules for "what does degraded mean"
  live. No I/O, no DB, no PubSub — just a function. Evolve the rules
  by editing this module and its tests; the rest of the system reads
  the result without caring how it was reached.

  See `docs/healthcheck.md` for the full status-atom vocabulary,
  the degrade-hysteresis threshold (3 consecutive bad ticks before
  flipping to `:degraded`), and the decision matrix.

  The caller passes `consecutive_failures` already including the
  current tick — "bad ticks in a row including this one." Recovery
  is single-tick at the 30s cadence: a brief flicker on a transient
  probe is a 30s aesthetic blip, not worth the dual-counter
  machinery to suppress.
  """

  @type l1 :: :healthy | :unhealthy | :starting | :unknown
  @type l2 :: :ok | :degraded | :unreachable | :unknown
  @type status :: :healthy | :degraded | :starting | :unreachable | :unknown
  @type layer :: :machine | :app | :both | nil

  @type input :: %{
          required(:l1) => l1(),
          required(:l2) => l2(),
          optional(:prev_status) => status() | nil,
          optional(:consecutive_failures) => non_neg_integer()
        }

  @type output :: %{
          status: status(),
          reason: String.t() | nil,
          layer: layer()
        }

  @degrade_threshold 3

  def degrade_threshold, do: @degrade_threshold

  @spec derive(input()) :: output()
  def derive(input) do
    input = normalize(input)

    cond do
      # Boot grace — platform says still starting; don't consult L2.
      input.l1 == :starting ->
        %{status: :starting, reason: "machine boot grace", layer: :machine}

      # Machine layer says broken — overrides any L2 result, including
      # passing ones. Trust the platform on machine state.
      input.l1 == :unhealthy ->
        %{status: :degraded, reason: "machine unhealthy", layer: :machine}

      # No signal anywhere.
      input.l1 == :unknown and input.l2 == :unknown ->
        %{status: :unknown, reason: "no signal from either layer", layer: :both}

      # Steady-state happy path — single good tick recovers from
      # any prior bad state.
      input.l1 == :healthy and input.l2 == :ok ->
        %{status: :healthy, reason: nil, layer: nil}

      # App-layer trouble while machine is fine. Apply degrade
      # hysteresis: require @degrade_threshold consecutive failures
      # before flipping to :degraded / :unreachable.
      input.l1 == :healthy and input.l2 in [:degraded, :unreachable] ->
        if input.consecutive_failures >= @degrade_threshold do
          status = if input.l2 == :unreachable, do: :unreachable, else: :degraded

          %{
            status: status,
            reason: "app #{input.l2} for #{input.consecutive_failures} ticks",
            layer: :app
          }
        else
          %{
            status: input.prev_status || :healthy,
            reason: "transient app blip; not yet degraded",
            layer: nil
          }
        end

      # L1 unknown but L2 ok — app is clearly responding. Some
      # machines (legacy harnesses created before we added
      # `services.checks` to their Fly config) will *always* have
      # L1 = :unknown because the platform has no check defined.
      # Treating that as :healthy means the app-level signal wins
      # when the platform-level one is absent. A platform check
      # *failing* (`:unhealthy`) is still :degraded — that
      # asymmetry is intentional.
      input.l1 == :unknown and input.l2 == :ok ->
        %{
          status: :healthy,
          reason: "app responding; no platform check configured",
          layer: nil
        }

      # Catch-all — ambiguous, hold previous if known.
      true ->
        %{
          status: input.prev_status || :unknown,
          reason: "ambiguous signals; holding previous status",
          layer: nil
        }
    end
  end

  defp normalize(input) do
    %{
      l1: Map.get(input, :l1, :unknown),
      l2: Map.get(input, :l2, :unknown),
      prev_status: Map.get(input, :prev_status),
      consecutive_failures: Map.get(input, :consecutive_failures, 0)
    }
  end
end
