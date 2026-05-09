defmodule GBrain.HealthMonitor do
  @moduledoc """
  Single GenServer that owns probing every running machine on a
  cadence, deriving a status from L1 + L2 + history, persisting
  transitions, and broadcasting changes to LiveView subscribers.

  Lifecycle:

    * `:tick` every 30s (first tick jittered to avoid cold-start storm)
    * For each runnable machine, in parallel (max 16 concurrent):
      - L1 probe via the configured `MachineAdapter.machine_health/2`
      - L2 probe via the runtime's `app_health/1` (Memories or Harnesses)
      - Combine via `HealthDerivation.derive/1`
      - Update `memory_health` row (always — cheap fields like
        last_probed_at + consecutive_failures)
      - On status change: write `memory_health_transitions` row +
        broadcast on `Phoenix.PubSub` topic `memory_health:<id>`
      - Log a structured `[:gbrain, :health, :probe]` telemetry event

  V1 scope: Memories only. Harnesses get probed in Phase 7.8 — same
  module, just adds harness-side dispatch.

  See `docs/healthcheck.md` for the full system. See
  `docs/plans/healthcheck.md` for the why-it-looks-like-this.
  """

  use GenServer
  require Logger

  alias GBrain.{Harnesses, HealthDerivation, Memories}
  alias GBrain.Infra.MachineAdapter

  @tick_interval :timer.seconds(30)
  @per_probe_timeout_ms :timer.seconds(10)
  @max_concurrency 16

  # Public liveness probe — operators ask "is the monitor alive and
  # ticking?" via `mix gbrain.healthcheck.status`.
  @stale_threshold_seconds 90

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  end

  @doc "Liveness summary for operators."
  def status do
    GenServer.call(__MODULE__, :status, 5_000)
  end

  @doc """
  One-shot out-of-band probe for a specific machine. Used by the
  ProvisionMemory worker on completion so the UI doesn't have to wait
  a full tick before the status pill flips off `:provisioning`.
  """
  def probe_now({:memory, memory_id}) when is_integer(memory_id) do
    GenServer.cast(__MODULE__, {:probe_now, {:memory, memory_id}})
  end

  def probe_now({:harness, harness_id}) when is_integer(harness_id) do
    GenServer.cast(__MODULE__, {:probe_now, {:harness, harness_id}})
  end

  @impl true
  def init(_opts) do
    # Stagger the first tick so a mothership restart doesn't hit
    # every machine simultaneously.
    Process.send_after(self(), :tick, :rand.uniform(@tick_interval))

    {:ok,
     %{
       last_tick_at: nil,
       last_tick_duration_ms: nil,
       last_tick_count: 0
     }}
  end

  @impl true
  def handle_call(:status, _from, state) do
    fresh? =
      state.last_tick_at &&
        DateTime.diff(DateTime.utc_now(), state.last_tick_at) < @stale_threshold_seconds

    {:reply,
     %{
       alive: true,
       last_tick_at: state.last_tick_at,
       last_tick_duration_ms: state.last_tick_duration_ms,
       last_tick_count: state.last_tick_count,
       fresh: fresh? || false,
       tick_interval_ms: @tick_interval,
       stale_threshold_s: @stale_threshold_seconds
     }, state}
  end

  @impl true
  def handle_cast({:probe_now, {:memory, memory_id}}, state) do
    case Memories.get(memory_id) do
      nil ->
        :ok

      memory ->
        case Memories.current_machine(memory) do
          nil -> :ok
          machine -> safe_tick_one({:memory, memory, machine})
        end
    end

    {:noreply, state}
  end

  def handle_cast({:probe_now, {:harness, harness_id}}, state) do
    case Harnesses.get(harness_id) do
      nil ->
        :ok

      harness ->
        case Harnesses.current_machine(harness) do
          nil -> :ok
          machine -> safe_tick_one({:harness, harness, machine})
        end
    end

    {:noreply, state}
  end

  @impl true
  def handle_info(:tick, state) do
    started = System.monotonic_time(:millisecond)

    memory_jobs = Enum.map(Memories.list_runnable(), fn {m, mach} -> {:memory, m, mach} end)
    harness_jobs = Enum.map(Harnesses.list_runnable(), fn {h, mach} -> {:harness, h, mach} end)
    machines = memory_jobs ++ harness_jobs

    machines
    |> Task.async_stream(&safe_tick_one/1,
      max_concurrency: @max_concurrency,
      timeout: @per_probe_timeout_ms,
      on_timeout: :kill_task
    )
    |> Stream.run()

    duration = System.monotonic_time(:millisecond) - started

    :telemetry.execute(
      [:gbrain, :health, :tick],
      %{duration_ms: duration, machine_count: length(machines)},
      %{}
    )

    Process.send_after(self(), :tick, @tick_interval)

    {:noreply,
     %{
       state
       | last_tick_at: DateTime.utc_now(),
         last_tick_duration_ms: duration,
         last_tick_count: length(machines)
     }}
  end

  # Wrap tick_one so a single bad probe can't crash the monitor.
  defp safe_tick_one({kind, owner, machine}) do
    try do
      tick_one({kind, owner, machine})
    rescue
      err ->
        Logger.error(
          "[health] tick_one crashed for #{kind} ##{owner.id}: " <>
            Exception.format(:error, err, __STACKTRACE__)
        )
    end
  end

  defp tick_one({kind, owner, machine}) do
    started = System.monotonic_time(:millisecond)
    adapter = MachineAdapter.adapter()
    tenant_opts = tenant_opts(kind, owner)

    l1_task =
      Task.async(fn ->
        case adapter.machine_health(machine.external_id, tenant_opts) do
          {:ok, status} -> status
          {:error, _} -> :unknown
        end
      end)

    l2_task = Task.async(fn -> probe_app_health(kind, owner) end)

    l1 = Task.await(l1_task, @per_probe_timeout_ms)
    l2 = Task.await(l2_task, @per_probe_timeout_ms)

    prev = get_health(kind, machine)
    prev_status = (prev && prev.status) || :unknown
    prev_failures = (prev && prev.consecutive_failures) || 0

    derived =
      HealthDerivation.derive(%{
        l1: l1,
        l2: l2,
        prev_status: prev_status,
        consecutive_failures: prev_failures
      })

    consecutive_failures =
      if derived.status == :healthy, do: 0, else: prev_failures + 1

    {:ok, _health} =
      upsert_health(kind, machine, %{
        status: derived.status,
        reason: derived.reason,
        layer: derived.layer,
        consecutive_failures: consecutive_failures,
        last_probed_at: DateTime.utc_now(),
        last_l1: to_string(l1),
        last_l2: to_string(l2)
      })

    duration = System.monotonic_time(:millisecond) - started

    :telemetry.execute(
      [:gbrain, :health, :probe],
      %{duration_ms: duration},
      %{
        kind: kind,
        owner_id: owner.id,
        machine_id: machine.id,
        l1: l1,
        l2: l2,
        status: derived.status
      }
    )

    if derived.status != prev_status do
      record_transition(kind, owner, machine, prev_status, derived, l1, l2, consecutive_failures)
    end

    :ok
  end

  # ── Per-runtime dispatch ──────────────────────────────────────────

  defp tenant_opts(:memory, owner), do: MachineAdapter.adapter().per_call_opts(owner.id)
  defp tenant_opts(:harness, owner), do: MachineAdapter.adapter().per_call_opts(owner.id)

  defp probe_app_health(:memory, memory), do: Memories.app_health(memory)
  defp probe_app_health(:harness, harness), do: Harnesses.app_health(harness)

  defp get_health(:memory, machine), do: Memories.get_health(machine)
  defp get_health(:harness, machine), do: Harnesses.get_health(machine)

  defp upsert_health(:memory, machine, attrs), do: Memories.upsert_health(machine, attrs)
  defp upsert_health(:harness, machine, attrs), do: Harnesses.upsert_health(machine, attrs)

  defp record_health_transition(:memory, machine, attrs),
    do: Memories.record_health_transition(machine, attrs)

  defp record_health_transition(:harness, machine, attrs),
    do: Harnesses.record_health_transition(machine, attrs)

  defp pubsub_topic(:memory, owner), do: "memory_health:#{owner.id}"
  defp pubsub_topic(:harness, owner), do: "harness_health:#{owner.id}"

  defp record_transition(kind, owner, machine, prev_status, derived, l1, l2, consecutive_failures) do
    {:ok, _} =
      record_health_transition(kind, machine, %{
        from_status: to_string(prev_status),
        to_status: to_string(derived.status),
        reason: derived.reason,
        layer: derived.layer && to_string(derived.layer),
        payload: %{
          l1: to_string(l1),
          l2: to_string(l2),
          consecutive_failures: consecutive_failures
        },
        at: DateTime.utc_now()
      })

    Phoenix.PubSub.broadcast(
      GBrain.PubSub,
      pubsub_topic(kind, owner),
      {:health_change, derived}
    )

    Logger.info(
      "[health] #{kind} ##{owner.id} #{prev_status} → #{derived.status}" <>
        if(derived.reason, do: " (#{derived.reason})", else: "")
    )

    :ok
  end
end
