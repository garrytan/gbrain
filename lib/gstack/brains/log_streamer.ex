defmodule GStack.Brains.LogStreamer do
  @moduledoc """
  Per-brain log streamer. After a brain's machine is provisioned,
  `Brains.provision/1` starts one of these under
  `GStack.Brains.LogStreamerSupervisor`. The streamer broadcasts log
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

  alias GStack.Brains
  alias GStack.Brains.{Brain, Machine}

  @poll_ms 2_000
  @max_idle_polls 1_800

  @doc """
  Start streaming for a brain under the LogStreamerSupervisor.
  """
  @spec start(Brain.t() | integer()) :: DynamicSupervisor.on_start_child()
  def start(%Brain{id: id}), do: start(id)

  def start(brain_id) when is_integer(brain_id) do
    Task.Supervisor.start_child(
      GStack.Brains.LogStreamerSupervisor,
      __MODULE__,
      :run,
      [brain_id],
      restart: :transient
    )
  end

  @doc false
  def run(brain_id) do
    case Brains.get(brain_id) do
      nil ->
        :ok

      %Brain{} = brain ->
        case Brains.current_machine(brain) do
          nil -> :ok
          %Machine{adapter: :docker} -> stream_docker(brain)
          %Machine{adapter: :fly} = machine -> poll_fly(brain, machine, nil, 0)
          _ -> :ok
        end
    end
  end

  # ── Docker: docker logs -f via Port ─────────────────────────────

  defp stream_docker(%Brain{id: brain_id} = brain) do
    container = "gbrain-b#{brain_id}"

    case System.find_executable("docker") do
      nil ->
        Brains.log(brain, "[streamer] docker binary not on PATH; no log stream available")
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

        Brains.log(brain, "[streamer] following docker logs for #{container}")
        docker_loop(brain, port)
    end
  end

  defp docker_loop(brain, port) do
    receive do
      {^port, {:data, {_kind, line}}} ->
        Brains.log(brain, sanitize(line))
        docker_loop(brain, port)

      {^port, {:exit_status, status}} ->
        Brains.log(brain, "[streamer] docker logs exited (status #{status})")
        :ok
    end
  end

  # ── Fly: poll machine state, broadcast transitions ──────────────

  defp poll_fly(_brain, _machine, _last_state, idle_polls) when idle_polls >= @max_idle_polls do
    :ok
  end

  defp poll_fly(%Brain{} = brain, %Machine{} = machine, last_state, idle_polls) do
    fly_machine_id = fly_machine_id(machine)

    case fly_machine_id && fetch_fly_status(fly_machine_id) do
      nil ->
        :ok

      {:ok, :missing} ->
        Brains.log(brain, "[streamer] machine no longer exists on Fly")
        :ok

      {:ok, state} when state == last_state ->
        Process.sleep(@poll_ms)
        poll_fly(brain, machine, state, idle_polls + 1)

      {:ok, state} ->
        Brains.log(brain, "[streamer] fly state: #{state}")
        Brains.broadcast_status(brain, map_fly_state(state))
        Process.sleep(@poll_ms)
        poll_fly(brain, machine, state, 0)

      {:error, reason} ->
        Brains.log(brain, "[streamer] fly poll error: #{inspect(reason)}")
        Process.sleep(@poll_ms)
        poll_fly(brain, machine, last_state, idle_polls + 1)
    end
  end

  defp fly_machine_id(%Machine{} = machine) do
    case GStack.Repo.preload(machine, :fly_detail).fly_detail do
      nil -> nil
      detail -> detail.fly_machine_id
    end
  end

  defp fetch_fly_status(fly_machine_id) do
    GStack.Infra.MachineAdapter.adapter().get_status(fly_machine_id)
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
