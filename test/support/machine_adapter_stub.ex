defmodule GBrain.Infra.Adapters.Stub do
  @moduledoc """
  In-memory adapter used by tests that need `GBrain.Infra.GBrain`
  orchestration without actually calling docker/fly. Records every call
  in an Agent so tests can assert on them.
  """

  @behaviour GBrain.Infra.MachineAdapter

  def start_link,
    do: Agent.start_link(fn -> %{calls: [], machines: %{}, volumes: %{}, apps: MapSet.new()} end)

  def calls(agent), do: Agent.get(agent, & &1.calls) |> Enum.reverse()

  def put_status(agent, machine_id, status),
    do: Agent.update(agent, fn s -> put_in(s, [:machines, machine_id, :status], status) end)

  # Process-dict based plumbing so the behaviour callbacks can find their agent.
  def with_agent(agent, fun) do
    Process.put(:stub_agent, agent)

    try do
      fun.()
    after
      Process.delete(:stub_agent)
    end
  end

  defp agent, do: Process.get(:stub_agent) || raise("no stub agent bound")

  # Recording is for tests that introspect adapter call sequences via
  # `calls/1`. LiveView tests run mount in a separate process where
  # the test's `with_agent`-bound agent isn't visible — they don't
  # care about call records, they just need the adapter's return
  # values. Skip recording silently when no agent is bound.
  defp record(call) do
    case Process.get(:stub_agent) do
      nil -> :ok
      a -> Agent.update(a, fn s -> %{s | calls: [call | s.calls]} end)
    end
  end

  @impl true
  def ensure_app(harness_id) do
    record({:ensure_app, harness_id})
    Agent.update(agent(), fn s -> %{s | apps: MapSet.put(s.apps, harness_id)} end)
    :ok
  end

  @impl true
  def destroy_app(harness_id) do
    record({:destroy_app, harness_id})
    Agent.update(agent(), fn s -> %{s | apps: MapSet.delete(s.apps, harness_id)} end)
    :ok
  end

  @impl true
  def list_org_apps do
    record({:list_org_apps})
    apps = Agent.get(agent(), & &1.apps) |> Enum.map(&%{"name" => "stub-app-#{&1}"})
    {:ok, apps}
  end

  @impl true
  def create_volume(name, opts \\ []) do
    id = "vol-" <> name
    record({:create_volume, name, opts})
    Agent.update(agent(), fn s -> put_in(s, [:volumes, id], %{name: name}) end)
    {:ok, %{id: id}}
  end

  @impl true
  def destroy_volume(id, opts \\ []) do
    record({:destroy_volume, id, opts})
    Agent.update(agent(), fn s -> %{s | volumes: Map.delete(s.volumes, id)} end)
    :ok
  end

  @impl true
  def create_machine(name, opts \\ []) do
    id = "mach-" <> name
    record({:create_machine, name, opts})

    Agent.update(agent(), fn s ->
      put_in(s, [:machines, id], %{name: name, status: :started})
    end)

    {:ok, %{id: id, endpoint: %{host: "localhost", port: 18_042}}}
  end

  @impl true
  def start_machine(id, opts \\ []) do
    record({:start_machine, id, opts})
    Agent.update(agent(), fn s -> put_in(s, [:machines, id, :status], :started) end)
    :ok
  end

  @impl true
  def stop_machine(id, opts \\ []) do
    record({:stop_machine, id, opts})
    Agent.update(agent(), fn s -> put_in(s, [:machines, id, :status], :stopped) end)
    :ok
  end

  @impl true
  def restart_machine(id, opts \\ []) do
    record({:restart_machine, id, opts})
    :ok
  end

  @impl true
  def destroy_machine(id, opts \\ []) do
    record({:destroy_machine, id, opts})
    Agent.update(agent(), fn s -> %{s | machines: Map.delete(s.machines, id)} end)
    :ok
  end

  @impl true
  def get_status(id, opts \\ []) do
    record({:get_status, id, opts})

    case Agent.get(agent(), & &1.machines[id]) do
      nil -> {:ok, :missing}
      %{status: status} -> {:ok, status}
    end
  end

  @impl true
  def machine_health(id, opts \\ []) do
    record({:machine_health, id, opts})

    case Process.get(:stub_agent) do
      nil ->
        # Default: healthy in tests that don't drive the agent.
        {:ok, :healthy}

      _agent ->
        case Agent.get(agent(), &get_in(&1, [:machines, id, :health])) do
          nil -> {:ok, :unknown}
          status when is_atom(status) -> {:ok, status}
        end
    end
  end

  @impl true
  def endpoint_for(name, opts \\ []) do
    record({:endpoint_for, name, opts})
    {:ok, %{host: "localhost", port: 18_042}}
  end

  @impl true
  def notes_endpoint_for(name, opts \\ []) do
    record({:notes_endpoint_for, name, opts})
    # Encode brain id in the port so the StubClient can recover it
    # from the URL when serving canned responses (LiveView tests run
    # mount in a separate process from the test pid, so we can't use
    # the test's process dictionary). Brain id comes from the
    # `b<id>` adapter name shape.
    harness_id =
      case Integer.parse(String.trim_leading(name, "b")) do
        {n, _} -> n
        :error -> 0
      end

    {:ok, %{host: "127.0.0.1", port: 28_000 + harness_id}}
  end

  @impl true
  def inspect_machine(id, opts \\ []) do
    record({:inspect_machine, id, opts})

    # No agent bound (LiveView mount in another process, or any test
    # that doesn't run inside `with_agent/2`): hand back a healthy
    # snapshot so chat's compute-health probe doesn't crash. Tests
    # that care about specific machine states use put_status/3 against
    # the ownership-aware StubClient instead.
    snapshot =
      case Process.get(:stub_agent) do
        nil ->
          nil

        a ->
          Agent.get(a, & &1.machines[id])
      end

    case snapshot do
      nil ->
        {:ok, %{state: :started, restart_count: 0, events: [], image_ref: "stub-image"}}

      %{status: status} = m ->
        {:ok,
         %{
           state: status,
           restart_count: Map.get(m, :restart_count, 0),
           events: Map.get(m, :events, []),
           image_ref: Map.get(m, :image_ref, "stub-image"),
           exit_code: Map.get(m, :exit_code),
           oom_killed: Map.get(m, :oom_killed, false)
         }}
    end
  end

  @impl true
  def per_call_opts(_harness_id), do: []

  @impl true
  def audit_drift(_known_harness_ids), do: {:ok, :not_applicable}

  @impl true
  def exec(id, cmd, opts \\ []) do
    record({:exec, id, cmd, opts})

    case cmd do
      ["gbrain", "doctor" | _] -> {:ok, ~s|{"ok":true}|}
      _ -> {:ok, ""}
    end
  end
end
