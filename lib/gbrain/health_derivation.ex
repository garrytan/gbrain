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
  """

  @type l1 :: :healthy | :unhealthy | :starting | :unknown
  @type l2 :: :ok | :degraded | :unreachable | :not_paired | :unknown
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
  @recover_threshold 2

  def degrade_threshold, do: @degrade_threshold
  def recover_threshold, do: @recover_threshold

  @doc """
  Combine probes + history into a derived status. See the table in
  `docs/healthcheck.md` ("Decision matrix") for the rule order.
  """
  @spec derive(input()) :: output()
  def derive(input) do
    input = normalize(input)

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

      # Steady-state happy path.
      input.l1 == :healthy and input.l2 == :ok ->
        recover_or_stay_healthy(input)

      # App-layer trouble while machine is fine. Apply hysteresis:
      # require @degrade_threshold consecutive failures before flipping
      # to :degraded.
      input.l1 == :healthy and input.l2 in [:degraded, :unreachable] ->
        if input.consecutive_failures >= @degrade_threshold do
          status = if input.l2 == :unreachable, do: :unreachable, else: :degraded

          %{
            status: status,
            reason: "app #{input.l2} for #{input.consecutive_failures} ticks",
            layer: :app
          }
        else
          # Transient blip — hold previous status if it was healthy,
          # otherwise hold whatever it was (don't flap).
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

  # Recovery hysteresis: from :healthy stay :healthy, from :degraded
  # need @recover_threshold consecutive good ticks. We approximate the
  # "consecutive good" count as `prev was already healthy` OR caller
  # encodes recovery samples in `consecutive_failures` going to 0 via
  # this very tick. Simpler model: any single :healthy tick recovers
  # from :starting / :unknown; from :degraded / :unreachable it takes
  # @recover_threshold consecutive (caller resets counter on first
  # :ok, increments only on bad — so we read counter as "ticks since
  # last bad"; once it's 0 we know we just had a good one but we may
  # not have had two yet).
  defp recover_or_stay_healthy(%{prev_status: :healthy}),
    do: %{status: :healthy, reason: nil, layer: nil}

  defp recover_or_stay_healthy(%{prev_status: prev})
       when prev in [:starting, :unknown, nil],
       do: %{status: :healthy, reason: nil, layer: nil}

  # From :degraded / :unreachable: caller increments
  # consecutive_failures until first :healthy probe; the monitor
  # tracks "good ticks since last bad" separately when it sees a
  # :healthy probe. Here we approximate: once we're in this branch
  # (l1=:healthy, l2=:ok), the monitor will reset its bad-counter and
  # increment a good-counter; the recovery threshold is enforced by
  # the monitor reading both counters before calling derive again.
  # In V1 we accept that recovery happens on the first good tick;
  # the @recover_threshold is documented but applied at the monitor
  # level (deferred to phase 7.5).
  defp recover_or_stay_healthy(_),
    do: %{status: :healthy, reason: nil, layer: nil}

  defp normalize(input) do
    %{
      l1: Map.get(input, :l1, :unknown),
      l2: Map.get(input, :l2, :unknown),
      prev_status: Map.get(input, :prev_status),
      consecutive_failures: Map.get(input, :consecutive_failures, 0)
    }
  end
end
