defmodule GStack.Infra.GBrainTest do
  use ExUnit.Case, async: true

  alias GStack.Infra.Adapters.Stub
  alias GStack.Infra.GBrain

  setup do
    {:ok, agent} = Stub.start_link()
    %{agent: agent}
  end

  defp with_stub(agent, fun), do: Stub.with_agent(agent, fun)

  describe "provision/2" do
    test "creates volume, machine, and waits for a healthy doctor report", %{agent: agent} do
      with_stub(agent, fn ->
        assert {:ok, result} =
                 GBrain.provision("alice", adapter: Stub, sleep: fn _ -> :ok end)

        assert %{
                 machine_id: "mach-alice",
                 volume_id: "vol-alice",
                 host: "localhost",
                 port: 18_042
               } = result

        calls = Stub.calls(agent)
        assert Enum.any?(calls, &match?({:create_volume, "alice"}, &1))
        assert Enum.any?(calls, &match?({:create_machine, "alice", _}, &1))
        assert Enum.any?(calls, &match?({:exec, _, ["gbrain", "doctor" | _]}, &1))
      end)
    end

    test "fails with :health_timeout when doctor never passes", %{agent: agent} do
      # Adapter that creates resources but whose doctor output never reports ok.
      defmodule UnhealthyStub do
        @behaviour GStack.Infra.MachineAdapter
        def create_volume(_, _ \\ []), do: {:ok, %{id: "v"}}
        def destroy_volume(_), do: :ok
        def create_machine(_, _ \\ []), do: {:ok, %{id: "m", endpoint: %{host: "h", port: 1}}}
        def start_machine(_), do: :ok
        def stop_machine(_), do: :ok
        def restart_machine(_), do: :ok
        def destroy_machine(_), do: :ok
        def get_status(_), do: {:ok, :started}
        def exec(_, ["gbrain", "doctor" | _]), do: {:ok, ~s|{"ok":false}|}
        def exec(_, _), do: {:ok, ""}
      end

      with_stub(agent, fn ->
        assert {:error, :health_timeout} =
                 GBrain.provision("slow",
                   adapter: UnhealthyStub,
                   health_timeout_ms: 30,
                   sleep: fn _ -> :ok end
                 )
      end)
    end
  end

  describe "teardown/3" do
    test "destroys machine and volume", %{agent: agent} do
      with_stub(agent, fn ->
        {:ok, _} = Stub.create_volume("alice")
        {:ok, _} = Stub.create_machine("alice")

        assert :ok = GBrain.teardown("mach-alice", "vol-alice", adapter: Stub)

        calls = Stub.calls(agent)
        assert Enum.any?(calls, &match?({:destroy_machine, "mach-alice"}, &1))
        assert Enum.any?(calls, &match?({:destroy_volume, "vol-alice"}, &1))
      end)
    end

    test "is idempotent when called with nil ids" do
      assert :ok = GBrain.teardown(nil, nil, adapter: Stub)
    end
  end

  describe "status/2" do
    test "returns :missing when machine does not exist", %{agent: agent} do
      with_stub(agent, fn ->
        assert {:ok, :missing} = GBrain.status("mach-gone", adapter: Stub)
      end)
    end

    test "returns :started for running machine", %{agent: agent} do
      with_stub(agent, fn ->
        {:ok, _} = Stub.create_machine("alice")
        assert {:ok, :started} = GBrain.status("mach-alice", adapter: Stub)
      end)
    end
  end

  describe "doctor/2 and healthy?/2" do
    test "doctor parses JSON from exec", %{agent: agent} do
      with_stub(agent, fn ->
        assert {:ok, %{"ok" => true}} = GBrain.doctor("mach-alice", adapter: Stub)
      end)
    end

    test "healthy? is true for a passing doctor", %{agent: agent} do
      with_stub(agent, fn ->
        assert GBrain.healthy?("mach-alice", adapter: Stub)
      end)
    end
  end

  describe "run/3" do
    test "execs arbitrary gbrain commands", %{agent: agent} do
      with_stub(agent, fn ->
        assert {:ok, _} = GBrain.run("mach-alice", ["ask", "what do I know?"], adapter: Stub)

        assert Enum.any?(
                 Stub.calls(agent),
                 &match?({:exec, "mach-alice", ["gbrain", "ask", "what do I know?"]}, &1)
               )
      end)
    end
  end
end
