defmodule GBrain.Harnesses.LogStreamer do
  @moduledoc """
  Per-brain log streamer. After a brain's machine is provisioned,
  `Harnesses.provision/1` starts one of these under
  `GBrain.Harnesses.LogStreamerSupervisor`. The streamer broadcasts log
  lines and status transitions to the brain's PubSub topic so
  LiveViews see real-time output.

  Behavior depends on the machine adapter:

    * **Docker** (`adapter: :docker`) — spawns `docker logs -f` via a
      `Port` and forwards each line. Exits when the Port closes
      (container removed).

    * **Fly** (`adapter: :fly`) — polls `Fly.Machines.get_status/1`
      every 2s, broadcasts state transitions. Real container log
      streaming via Fly's logs API is a Phase 3 follow-up; for now we
      give a clear narrative of state changes.

    * **Anything else** (test stub, future adapters without a stream
      hook) — exits immediately.

  The streamer is `:transient` — supervisor won't restart it on a
  clean exit. If the underlying source dies, the streamer dies, and
  callers can re-start it explicitly.
  """

  use Task, restart: :transient

  alias GBrain.Harnesses
  alias GBrain.Harnesses.{Harness, Machine}

  @poll_ms 2_000
  @max_idle_polls 1_800

  @registry GBrain.Harnesses.LogStreamerRegistry

  @doc """
  Start streaming for a brain under the LogStreamerSupervisor.

  Idempotent: if a streamer is already running for this brain id (looked
  up via the unique Registry), returns `{:ok, existing_pid}` instead of
  spawning a duplicate. This matters because `Harnesses.provision/1` calls
  `start/1` on success, and a flapping container plus a manual
  Reprovision could otherwise stack streamers up.

  Returns `{:ok, :no_op}` without spawning a Task when there's nothing
  to stream — brain doesn't exist, has no machine, or runs on an
  adapter without a streaming hook (test stub). This keeps the
  Repo lookup in the caller's process (where the sandbox connection
  lives in tests) instead of racing the test pid exit from inside a
  detached Task.
  """
  @spec start(Harness.t() | integer()) ::
          DynamicSupervisor.on_start_child() | {:ok, :no_op}
  def start(%Harness{} = harness),
    do: start_with_machine(harness, Harnesses.current_machine(harness))

  def start(harness_id) when is_integer(harness_id) do
    case Harnesses.get(harness_id) do
      nil -> {:ok, :no_op}
      %Harness{} = harness -> start(harness)
    end
  end

  defp start_with_machine(_harness, nil), do: {:ok, :no_op}

  defp start_with_machine(%Harness{} = harness, %Machine{adapter: :docker}) do
    spawn_streamer(harness.id, {:docker, harness})
  end

  defp start_with_machine(%Harness{} = harness, %Machine{adapter: :fly} = machine) do
    machine = GBrain.Repo.preload(machine, :fly_detail)
    spawn_streamer(harness.id, {:fly, harness, machine})
  end

  defp start_with_machine(_harness, %Machine{}), do: {:ok, :no_op}

  defp spawn_streamer(harness_id, payload) do
    # `Registry.lookup` raises ArgumentError if the named registry isn't
    # running (e.g. a stale dev server booted before this child was
    # added to the supervision tree). The streamer is best-effort live
    # logs — never block provisioning on its absence.
    existing =
      try do
        Registry.lookup(@registry, harness_id)
      rescue
        ArgumentError -> []
      end

    case existing do
      [{pid, _}] when is_pid(pid) ->
        {:ok, pid}

      [] ->
        Task.Supervisor.start_child(
          GBrain.Harnesses.LogStreamerSupervisor,
          __MODULE__,
          :run,
          [harness_id, payload],
          restart: :transient
        )
    end
  end

  @doc false
  def run(harness_id, payload) do
    # Always exit cleanly. Whatever the underlying source does — Docker
    # daemon dies mid-stream, Fly API 502s in a loop, schema drift —
    # this Task should never raise back to its supervisor, because
    # abnormal exits count against the supervisor's restart budget and
    # a flapping streamer mustn't take down siblings.
    try do
      case Registry.register(@registry, harness_id, nil) do
        {:ok, _} -> :ok
        # Another streamer slipped in between our caller's lookup and
        # this register — yield to it.
        {:error, {:already_registered, _pid}} -> throw(:already_running)
      end

      case payload do
        {:docker, %Harness{} = harness} -> stream_docker(harness)
        {:fly, %Harness{} = harness, %Machine{} = machine} -> poll_fly(harness, machine, nil, 0)
      end
    catch
      :throw, :already_running ->
        :ok

      kind, reason ->
        # Defensive: we'd rather log + exit clean than have the supervisor
        # tally an abnormal exit. The brain's chat is unaffected — only
        # the live log stream stops.
        require Logger

        Logger.warning(
          "[log_streamer] #{inspect(kind)} #{inspect(reason)} for harness=#{harness_id}"
        )

        :ok
    end
  end

  # ── Docker: docker logs -f via Port ─────────────────────────────

  defp stream_docker(%Harness{id: harness_id} = harness) do
    container = "gbrain-b#{harness_id}"

    case System.find_executable("docker") do
      nil ->
        Harnesses.log(harness, "[streamer] docker binary not on PATH; no log stream available")
        :ok

      docker ->
        port =
          Port.open({:spawn_executable, docker}, [
            :binary,
            :exit_status,
            :stderr_to_stdout,
            {:line, 4096},
            args: ["logs", "-f", "--tail", "200", container]
          ])

        Harnesses.log(harness, "[streamer] following docker logs for #{container}")
        docker_loop(harness, port)
    end
  end

  defp docker_loop(harness, port) do
    receive do
      {^port, {:data, {_kind, line}}} ->
        Harnesses.log(harness, sanitize(line))
        docker_loop(harness, port)

      {^port, {:exit_status, status}} ->
        Harnesses.log(harness, "[streamer] docker logs exited (status #{status})")
        :ok
    end
  end

  # ── Fly: poll machine state, broadcast transitions ──────────────

  defp poll_fly(_brain, _machine, _last_state, idle_polls) when idle_polls >= @max_idle_polls do
    :ok
  end

  defp poll_fly(%Harness{} = harness, %Machine{} = machine, last_state, idle_polls) do
    fly_machine_id = fly_machine_id(machine)

    case fly_machine_id && fetch_fly_status(harness, fly_machine_id) do
      nil ->
        :ok

      {:ok, :missing} ->
        Harnesses.log(harness, "[streamer] machine no longer exists on Fly")
        :ok

      {:ok, state} when state == last_state ->
        Process.sleep(@poll_ms)
        poll_fly(harness, machine, state, idle_polls + 1)

      {:ok, state} ->
        Harnesses.log(harness, "[streamer] fly state: #{state}")
        Harnesses.broadcast_status(harness, map_fly_state(state))
        Process.sleep(@poll_ms)
        poll_fly(harness, machine, state, 0)

      {:error, reason} ->
        Harnesses.log(harness, "[streamer] fly poll error: #{inspect(reason)}")
        Process.sleep(@poll_ms)
        poll_fly(harness, machine, last_state, idle_polls + 1)
    end
  end

  # Machine arrives pre-loaded with :fly_detail (`start_with_machine`
  # does the preload in the caller's process so the Task does no Repo
  # work). A nil association just means there's no Fly id to poll yet.
  defp fly_machine_id(%Machine{fly_detail: nil}), do: nil
  defp fly_machine_id(%Machine{fly_detail: %{fly_machine_id: id}}), do: id
  defp fly_machine_id(%Machine{}), do: nil

  defp fetch_fly_status(%Harness{id: harness_id}, fly_machine_id) do
    adapter = GBrain.Infra.MachineAdapter.adapter()

    opts =
      if adapter == GBrain.Infra.Adapters.Fly do
        [app_name: GBrain.Infra.Adapters.Fly.Safety.tenant_app_name!(harness_id)]
      else
        []
      end

    adapter.get_status(fly_machine_id, opts)
  end

  defp map_fly_state(:started), do: :running
  defp map_fly_state(:stopped), do: :stopped
  defp map_fly_state(:failed), do: :degraded
  defp map_fly_state(:missing), do: :destroyed
  defp map_fly_state(_), do: :provisioning

  # ── Helpers ─────────────────────────────────────────────────────

  defp sanitize(line) when is_binary(line) do
    line
    |> String.replace(~r/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, "")
    |> String.trim_trailing()
  end
end
