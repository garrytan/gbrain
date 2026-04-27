defmodule GBrain.Infra.Adapters.Stub do
  @moduledoc """
  In-memory adapter used by tests that need `GBrain.Infra.GBrain`
  orchestration without actually calling docker/fly. Records every call
  in an Agent so tests can assert on them.
  """

  @behaviour GBrain.Infra.MachineAdapter

  def start_link, do: Agent.start_link(fn -> %{calls: [], machines: %{}, volumes: %{}} end)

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

  defp record(call) do
    Agent.update(agent(), fn s -> %{s | calls: [call | s.calls]} end)
  end

  @impl true
  def create_volume(name, opts \\ []) do
    id = "vol-" <> name
    record({:create_volume, name, opts})
    Agent.update(agent(), fn s -> put_in(s, [:volumes, id], %{name: name}) end)
    {:ok, %{id: id}}
  end

  @impl true
  def destroy_volume(id) do
    record({:destroy_volume, id})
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
  def start_machine(id) do
    record({:start_machine, id})
    Agent.update(agent(), fn s -> put_in(s, [:machines, id, :status], :started) end)
    :ok
  end

  @impl true
  def stop_machine(id) do
    record({:stop_machine, id})
    Agent.update(agent(), fn s -> put_in(s, [:machines, id, :status], :stopped) end)
    :ok
  end

  @impl true
  def restart_machine(id) do
    record({:restart_machine, id})
    :ok
  end

  @impl true
  def destroy_machine(id) do
    record({:destroy_machine, id})
    Agent.update(agent(), fn s -> %{s | machines: Map.delete(s.machines, id)} end)
    :ok
  end

  @impl true
  def get_status(id) do
    record({:get_status, id})

    case Agent.get(agent(), & &1.machines[id]) do
      nil -> {:ok, :missing}
      %{status: status} -> {:ok, status}
    end
  end

  @impl true
  def exec(id, cmd) do
    record({:exec, id, cmd})

    case cmd do
      ["gbrain", "doctor" | _] -> {:ok, ~s|{"ok":true}|}
      _ -> {:ok, ""}
    end
  end
end
