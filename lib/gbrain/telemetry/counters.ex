defmodule GBrain.Telemetry.Counters do
  @moduledoc """
  Process-cheap in-memory counters surfaced by `/ministry/system`.

  Backed by `:counters` (atomic integers, lock-free) stashed in
  `:persistent_term`. Per BEAM node. Reset on boot — that's the
  point: the operator sees "since this node started" deltas next to
  `:erlang.statistics(:wall_clock)` and does the math.

  We don't try to be Prometheus. This is the bare minimum so the
  ministry dashboard can show "this many 402s went out since boot"
  without standing up a metrics pipeline. If/when we want
  proper time-series we add a real metric backend; this module
  becomes its writer-side adapter then.

  Bump from anywhere on the hot path — `bump/1` is one atomic
  increment, no GenServer roundtrip, no logger handler chain.
  """

  @counters [
    :byok_missing_key_402,
    :rate_limit_429,
    :logger_error,
    :logger_warning
  ]

  @term_key {__MODULE__, :ref}
  @boot_key {__MODULE__, :boot_at}

  @doc """
  Call once at application boot, before any `bump/1` calls happen.
  Idempotent — calling twice keeps the original ref + boot timestamp.
  """
  @spec attach() :: :ok
  def attach do
    case :persistent_term.get(@term_key, :missing) do
      :missing ->
        ref = :counters.new(length(@counters), [:atomics])
        :persistent_term.put(@term_key, ref)
        :persistent_term.put(@boot_key, DateTime.utc_now())
        :ok

      _ref ->
        :ok
    end
  end

  @doc """
  Atomically increment `name` by 1. Returns `:ok`. Safe to call
  before `attach/0` — it'll no-op rather than crash, so the hot
  path doesn't depend on boot ordering.
  """
  @spec bump(atom()) :: :ok
  def bump(name) when name in @counters do
    case :persistent_term.get(@term_key, :missing) do
      :missing -> :ok
      ref -> :counters.add(ref, index(name), 1)
    end
  end

  @doc """
  Snapshot every counter. Returns `%{name => count}` plus a
  `:boot_at` DateTime so the caller can compute the rate / window.
  """
  @spec snapshot() :: %{atom() => integer() | DateTime.t()}
  def snapshot do
    boot = :persistent_term.get(@boot_key, nil)

    case :persistent_term.get(@term_key, :missing) do
      :missing ->
        Enum.into(@counters, %{boot_at: boot}, &{&1, 0})

      ref ->
        Enum.into(@counters, %{boot_at: boot}, fn name ->
          {name, :counters.get(ref, index(name))}
        end)
    end
  end

  defp index(name), do: 1 + Enum.find_index(@counters, &(&1 == name))

  # ── :logger handler ─────────────────────────────────────────────
  #
  # Attach as `:logger.add_handler(:gbrain_counters, GBrain.Telemetry.Counters, %{})`
  # to bump `:logger_error` / `:logger_warning` on every error/warning
  # log emission. Same pattern as `GBrain.Secrets.LoggerAlarm`; we
  # piggy-back on the existing logger pipeline rather than wrapping
  # `Logger.error`/`Logger.warning` at the call site.

  @doc false
  def log(%{level: level}, _config) when level in [:error, :critical, :alert, :emergency] do
    bump(:logger_error)
    :ok
  end

  def log(%{level: :warning}, _config) do
    bump(:logger_warning)
    :ok
  end

  def log(_event, _config), do: :ok
end
