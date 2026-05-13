defmodule GBrain.HealthMonitor do
  @moduledoc """
  Single GenServer that owns probing every running machine on a
  cadence, deriving a status from L1 + L2 + history, persisting
  transitions, and broadcasting changes to LiveView subscribers.

  Lifecycle:

    * `:tick` every 5s (the fastest cadence — unreachable machines
      get probed at this rate so a degraded fleet recovers quickly).
    * Per-machine cadence is *adaptive*: each tick we ask, for every
      runnable machine, "has enough time elapsed since the last probe
      given the machine's current derived status?" Healthy machines
      skip most ticks; only those overdue per their status's interval
      actually get probed:

        :unreachable        → 5s   (probe every tick — recover fast)
        :starting           → 10s  (transient state; should resolve fast)
        :degraded           → 10s
        :healthy, :unknown  → 30s  (the steady-state cost)

      Machines without a health row yet (just provisioned) always
      probe — that's how the status pill flips off `:provisioning`.

    * For each due machine, in parallel (max 16 concurrent):
      - L1 probe via the configured `MachineAdapter.machine_health/2`
      - L2 probe via the runtime's `app_health/1` (Memories or Harnesses)
      - Combine via `HealthDerivation.derive/1`
      - Update `machine_health` row (always — cheap fields like
        last_probed_at + consecutive_failures)
      - On status change: write `machine_health_transitions` row +
        broadcast on `Phoenix.PubSub` topic `machine_health:<machine_id>`
      - Log a structured `[:gbrain, :health, :probe]` telemetry event

  Both Harnesses and Memories run through the same machine probe
  loop; the `kind` carried alongside picks which app-level
  `app_health/1` to call.

  Why adaptive cadence is the right primitive: fleet management is
  the product. An unreachable machine sitting unprobed for 30s burns
  half a minute of customer-visible outage we could have used to
  attempt recovery (see `docs/plans/fleet-manager.md`). A healthy
  machine probed every 5s would multiply our DB write rate by 6x for
  no benefit. Pick the cadence per-machine.

  See `docs/healthcheck.md` for the full system. See
  `docs/plans/healthcheck.md` for the why-it-looks-like-this and
  `docs/plans/fleet-manager.md` for where this is heading.
  """

  use GenServer
  require Logger

  alias GBrain.{Harnesses, HealthDerivation, Machines, Memories}
  alias GBrain.Machines.Machine
  alias GBrain.Infra.MachineAdapter

  # Fastest probe cadence. Unreachable / starting / degraded machines
  # get this. Healthy ones effectively coalesce 6 ticks into one work
  # unit via `due?/2`.
  @tick_interval :timer.seconds(5)
  @per_probe_timeout_ms :timer.seconds(10)
  @max_concurrency 16

  # Per-status probe interval in *seconds*. Read at `due?/2`. Add new
  # status atoms here as `HealthDerivation` learns them.
  @interval_by_status %{
    unreachable: 5,
    starting: 10,
    degraded: 10,
    healthy: 30,
    unknown: 30
  }
  @default_interval_seconds 30

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  end

  @doc """
  One-shot out-of-band probe for a specific application's machine.
  Used by the provision workers on completion so the UI doesn't have
  to wait a full tick before the status pill flips off `:provisioning`.
  """
  def probe_now({:memory, memory_id}) when is_integer(memory_id) do
    GenServer.cast(__MODULE__, {:probe_now, {:memory, memory_id}})
  end

  def probe_now({:harness, harness_id}) when is_integer(harness_id) do
    GenServer.cast(__MODULE__, {:probe_now, {:harness, harness_id}})
  end

  @impl true
  def init(_opts) do
    send(self(), :tick)
    {:ok, %{}}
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
    # Schedule the next tick FIRST, before any work that could raise.
    # If the body of this handler crashes uncaught, the supervisor
    # restarts us and `init/1` schedules a fresh tick — but doing the
    # send_after up front means a transient crash on tick N still gets
    # tick N+1 queued at the right interval.
    Process.send_after(self(), :tick, @tick_interval)

    # Wrap the whole body so a transient DB error (Repo not started,
    # `machines` table missing during a `mix migrations.check` rollback,
    # connection blip) doesn't kill the GenServer and burn the
    # supervisor's restart budget. The next tick is already scheduled.
    try do
      do_tick()
    rescue
      err ->
        Logger.warning(
          "[health] tick body raised: " <> Exception.format(:error, err, __STACKTRACE__)
        )
    catch
      :exit, reason ->
        Logger.warning("[health] tick body exited: " <> inspect(reason))
    end

    {:noreply, state}
  end

  defp do_tick do
    started = System.monotonic_time(:millisecond)
    now = DateTime.utc_now()

    runnable = Machines.list_runnable()

    # Batch-fetch health rows for the runnable set in one query, then
    # filter to those whose per-status interval has elapsed. Healthy
    # machines naturally coalesce: they only appear in `due` every
    # 6 ticks (30s / 5s). Newly-provisioned machines (no health row)
    # always pass `due?` so the status pill flips off `:provisioning`
    # without waiting a full interval.
    health_by_machine_id =
      runnable
      |> Enum.map(fn {_, _, machine} -> machine.id end)
      |> Machines.health_map_for()

    due =
      Enum.filter(runnable, fn {_, _, machine} ->
        due?(Map.get(health_by_machine_id, machine.id), now)
      end)

    # Capture results so a per-machine timeout (`on_timeout: :kill_task`
    # → `{:exit, :timeout}`) doesn't disappear silently. Pairing each
    # input with its result lets us log + emit telemetry naming the
    # machine whose probe wedged.
    results =
      due
      |> Task.async_stream(&safe_tick_one/1,
        max_concurrency: @max_concurrency,
        timeout: @per_probe_timeout_ms,
        on_timeout: :kill_task,
        ordered: true
      )
      |> Enum.to_list()

    Enum.zip(due, results)
    |> Enum.each(fn
      {_, {:ok, _}} ->
        :ok

      {{kind, owner, machine}, {:exit, reason}} ->
        Logger.warning(
          "[health] probe wedged for #{kind} ##{owner.id} machine ##{machine.id}: " <>
            inspect(reason)
        )

        :telemetry.execute(
          [:gbrain, :health, :probe_timeout],
          %{count: 1},
          %{kind: kind, owner_id: owner.id, machine_id: machine.id, reason: reason}
        )
    end)

    duration = System.monotonic_time(:millisecond) - started

    :telemetry.execute(
      [:gbrain, :health, :tick],
      %{
        duration_ms: duration,
        runnable_count: length(runnable),
        due_count: length(due)
      },
      %{}
    )
  end

  @doc """
  Is this machine due for a probe at `now`?

    * Never probed (no health row, or `last_probed_at` nil): true.
    * Otherwise: true iff `now - last_probed_at >= interval_for(status)`.

  Pure and public for unit testing. The tick loop calls this against
  every runnable machine each tick.
  """
  @spec due?(GBrain.Machines.Health.t() | nil, DateTime.t()) :: boolean()
  def due?(nil, _now), do: true
  def due?(%{last_probed_at: nil}, _now), do: true

  def due?(%{status: status, last_probed_at: %DateTime{} = at}, %DateTime{} = now) do
    DateTime.diff(now, at, :second) >= interval_seconds_for(status)
  end

  @doc """
  Seconds between probes for a machine in `status`. Falls back to
  `@default_interval_seconds` for status atoms we haven't tabulated.
  """
  @spec interval_seconds_for(atom() | String.t()) :: pos_integer()
  def interval_seconds_for(status) when is_atom(status),
    do: Map.get(@interval_by_status, status, @default_interval_seconds)

  def interval_seconds_for(status) when is_binary(status) do
    case String.to_existing_atom(status) do
      atom -> interval_seconds_for(atom)
    end
  rescue
    ArgumentError -> @default_interval_seconds
  end

  # Wrap tick_one so a single bad probe can't crash the monitor.
  # Catches both raised errors AND non-normal exits (Task.yield
  # timeouts, DB-connection ownership errors, etc.) — `try/rescue`
  # alone misses exits.
  defp safe_tick_one({kind, owner, machine}) do
    try do
      tick_one({kind, owner, machine})
    rescue
      err ->
        Logger.error(
          "[health] tick_one crashed for #{kind} ##{owner.id} machine ##{machine.id}: " <>
            Exception.format(:error, err, __STACKTRACE__)
        )

        :ok
    catch
      :exit, reason ->
        Logger.error(
          "[health] tick_one exited for #{kind} ##{owner.id} machine ##{machine.id}: " <>
            inspect(reason)
        )

        :ok
    end
  end

  defp tick_one({kind, owner, machine}) do
    started = System.monotonic_time(:millisecond)
    adapter = MachineAdapter.adapter()
    # Per-machine opts: routes the L1 Fly check to the machine's
    # actual app (`gbrain-machines-<target>` for new rows, legacy
    # `gbrain-tenant-<target>-N` for pre-shared-app harnesses).
    tenant_opts = Machines.adapter_opts_for(machine)

    # `Task.async` + `Task.yield` instead of `Task.await` so a slow
    # probe returns `nil` (we treat as `:unknown`) instead of exiting
    # the calling process. `Task.shutdown(:brutal_kill)` cleans up the
    # task synchronously without leaking it.
    l1_task =
      Task.async(fn ->
        case adapter.machine_health(machine.external_id, tenant_opts) do
          {:ok, status} -> status
          {:error, _} -> :unknown
        end
      end)

    l2_task = Task.async(fn -> probe_app_health(kind, owner, machine) end)

    l1 = await_with_timeout(l1_task)
    l2 = await_with_timeout(l2_task)

    prev = Machines.get_health(machine)
    prev_status = (prev && prev.status) || :unknown
    prev_failures = (prev && prev.consecutive_failures) || 0

    new_failures = if l1 == :healthy and l2 == :ok, do: 0, else: prev_failures + 1

    derived =
      HealthDerivation.derive(%{
        l1: l1,
        l2: l2,
        prev_status: prev_status,
        consecutive_failures: new_failures
      })

    case Machines.upsert_health(machine, %{
           status: derived.status,
           reason: derived.reason,
           layer: derived.layer,
           consecutive_failures: new_failures,
           last_probed_at: DateTime.utc_now(),
           last_l1: to_string(l1),
           last_l2: to_string(l2)
         }) do
      {:ok, _} ->
        :ok

      {:error, changeset} ->
        Logger.error(
          "[health] upsert_health failed for machine ##{machine.id}: " <>
            inspect(changeset.errors)
        )
    end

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
      record_transition(kind, owner, machine, prev_status, derived, l1, l2, new_failures)
    end

    maybe_recover_lifecycle(kind, owner, machine, derived)

    :ok
  end

  @doc """
  Auto-heal: when the derived health is `:healthy` but the lifecycle
  status is still `:degraded` (e.g., a prior upgrade failed and left
  it stuck), flip the lifecycle back to `:running`. This used to live
  on the now-deleted Phoenix.Presence agent-channel rejoin; the
  observer (this monitor) is the natural place for it now — Postgres
  is the source of truth and the observation is the signal.

  Public for unit-testing the predicate behavior; not part of the
  module's call-site contract. The tick loop calls it directly.
  """
  @spec maybe_recover_lifecycle(:harness | :memory, struct(), Machine.t(), map()) :: :ok
  def maybe_recover_lifecycle(
        :harness,
        %Harnesses.Harness{} = harness,
        %Machine{status: :degraded},
        %{status: :healthy}
      ) do
    _ =
      Harnesses.Lifecycle.mark_running(harness,
        source: :recovery_worker,
        reason: "health probe recovered"
      )

    :ok
  end

  # Memories don't have a Lifecycle module today; their machine status
  # gets driven through the provision/recreate flow only. If/when a
  # Memories.Lifecycle lands, mirror the harness clause above.
  def maybe_recover_lifecycle(_kind, _owner, _machine, _derived), do: :ok

  defp await_with_timeout(task) do
    case Task.yield(task, @per_probe_timeout_ms) || Task.shutdown(task, :brutal_kill) do
      {:ok, result} -> result
      {:exit, _reason} -> :unknown
      nil -> :unknown
    end
  end

  defp probe_app_health(:memory, memory, machine), do: Memories.app_health(memory, machine)
  defp probe_app_health(:harness, harness, machine), do: Harnesses.app_health(harness, machine)

  defp record_transition(kind, owner, machine, prev_status, derived, l1, l2, consecutive_failures) do
    case Machines.record_health_transition(machine, %{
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
         }) do
      {:ok, _} ->
        :ok

      {:error, changeset} ->
        Logger.error(
          "[health] transition write failed for machine ##{machine.id}: " <>
            inspect(changeset.errors)
        )
    end

    Phoenix.PubSub.broadcast(
      GBrain.PubSub,
      Machines.health_topic(machine.id),
      {:health_change, derived}
    )

    Logger.info(
      "[health] #{kind} ##{owner.id} machine ##{machine.id} #{prev_status} → #{derived.status}" <>
        if(derived.reason, do: " (#{derived.reason})", else: "")
    )

    :ok
  end
end
