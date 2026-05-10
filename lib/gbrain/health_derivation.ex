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
  hysteresis thresholds (3 to enter `:degraded`, 2 to recover), and
  decision matrix.

  The caller passes streak counters that already include the current
  tick — `consecutive_failures` is "bad ticks in a row including this
  one", `consecutive_successes` is "good ticks in a row including this
  one." The derivation reads those counters against fixed thresholds.
  """

  @type l1 :: :healthy | :unhealthy | :starting | :unknown
  @type l2 :: :ok | :degraded | :unreachable | :not_paired | :unknown
  @type status :: :healthy | :degraded | :starting | :unreachable | :unknown
  @type layer :: :machine | :app | :both | nil

  @type input :: %{
          required(:l1) => l1(),
          required(:l2) => l2(),
          optional(:prev_status) => status() | nil,
          optional(:consecutive_failures) => non_neg_integer(),
          optional(:consecutive_successes) => non_neg_integer()
        }

  @type output :: %{
          status: status(),
          reason: String.t() | nil,
          layer: layer()
        }

  @degrade_threshold 3
  @recover_threshold 2

  def degrade_threshold, do: @degrade_threshold
  def recover_threshold, do: @recover_threshold

  @doc """
  Combine probes + streak counters into a derived status.

  Caller-side counter discipline: pass the counter values that
  *include this tick*. If this tick is healthy, `consecutive_successes`
  is `prev + 1` and `consecutive_failures` is 0; if it's unhealthy,
  the reverse. The monitor handles this; pure-function callers
  (tests) compose the same way.
  """
  @spec derive(input()) :: output()
  def derive(input) do
    input = normalize(input)
    healthy_tick? = input.l1 == :healthy and input.l2 == :ok

    cond do
      # Boot grace — platform says still starting; don't consult L2.
      input.l1 == :starting ->
        %{status: :starting, reason: "machine boot grace", layer: :machine}

      # Pairing window — workload exists but mothership hasn't yet
      # minted credentials. Same UX as boot grace.
      input.l2 == :not_paired ->
        %{status: :starting, reason: "pairing in progress", layer: :app}

      # Machine layer says broken — overrides any L2 result, including
      # passing ones. Trust the platform on machine state.
      input.l1 == :unhealthy ->
        %{status: :degraded, reason: "machine unhealthy", layer: :machine}

      # No signal anywhere.
      input.l1 == :unknown and input.l2 == :unknown ->
        %{status: :unknown, reason: "no signal from either layer", layer: :both}

      # Steady-state happy path — apply recovery hysteresis when the
      # previous status was bad.
      healthy_tick? ->
        recover(input)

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

      # L1 unknown but L2 ok — partial signal. Hold previous if any.
      input.l1 == :unknown and input.l2 == :ok ->
        %{
          status: input.prev_status || :unknown,
          reason: "machine probe unavailable; app responding",
          layer: :machine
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

  # Recovery rules:
  #   * `:healthy → :healthy` — already there, stay.
  #   * `:starting / :unknown / nil → :healthy` — these aren't failures,
  #     don't gate behind hysteresis.
  #   * `:degraded / :unreachable → :healthy` — gated by
  #     `@recover_threshold` consecutive healthy ticks. Until the
  #     threshold is met we hold the bad status; the streak counter
  #     keeps advancing.
  defp recover(%{prev_status: :healthy}),
    do: %{status: :healthy, reason: nil, layer: nil}

  defp recover(%{prev_status: prev}) when prev in [:starting, :unknown, nil],
    do: %{status: :healthy, reason: nil, layer: nil}

  defp recover(%{prev_status: prev, consecutive_successes: successes})
       when prev in [:degraded, :unreachable] do
    if successes >= @recover_threshold do
      %{status: :healthy, reason: nil, layer: nil}
    else
      %{
        status: prev,
        reason: "recovering: #{successes}/#{@recover_threshold} healthy ticks",
        layer: nil
      }
    end
  end

  defp recover(_),
    do: %{status: :healthy, reason: nil, layer: nil}

  defp normalize(input) do
    %{
      l1: Map.get(input, :l1, :unknown),
      l2: Map.get(input, :l2, :unknown),
      prev_status: Map.get(input, :prev_status),
      consecutive_failures: Map.get(input, :consecutive_failures, 0),
      consecutive_successes: Map.get(input, :consecutive_successes, 0)
    }
  end
end
