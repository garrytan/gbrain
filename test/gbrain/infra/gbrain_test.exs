defmodule GBrain.Infra.GBrainTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Infra.GBrain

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
        assert Enum.any?(calls, &match?({:create_volume, "alice", _}, &1))
        assert Enum.any?(calls, &match?({:create_machine, "alice", _}, &1))
        assert Enum.any?(calls, &match?({:exec, _, ["gbrain", "doctor" | _], _}, &1))
      end)
    end

    test "fails with :health_timeout when doctor never passes", %{agent: agent} do
      # Adapter that creates resources but whose doctor output never reports ok.
      defmodule UnhealthyStub do
        @behaviour GBrain.Infra.MachineAdapter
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
        assert Enum.any?(calls, &match?({:destroy_machine, "mach-alice", _}, &1))
        assert Enum.any?(calls, &match?({:destroy_volume, "vol-alice", _}, &1))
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
                 &match?({:exec, "mach-alice", ["gbrain", "ask", "what do I know?"], _}, &1)
               )
      end)
    end
  end

  describe "ask/3" do
    defmodule AskStub do
      @behaviour GBrain.Infra.MachineAdapter
      def create_volume(_, _opts \\ []), do: {:ok, %{id: "v"}}
      def destroy_volume(_), do: :ok
      def create_machine(_, _opts \\ []), do: {:ok, %{id: "m", endpoint: %{host: "h", port: 1}}}
      def start_machine(_), do: :ok
      def stop_machine(_), do: :ok
      def restart_machine(_), do: :ok
      def destroy_machine(_), do: :ok
      def get_status(_), do: {:ok, :started}

      def exec(_id, cmd) do
        send(Process.get(:test_pid), {:exec_called, cmd})
        Process.get(:ask_reply, {:ok, "hello\n"})
      end
    end

    defmodule FlakeStub do
      @behaviour GBrain.Infra.MachineAdapter
      def create_volume(_, _opts \\ []), do: {:ok, %{id: "v"}}
      def destroy_volume(_), do: :ok
      def create_machine(_, _opts \\ []), do: {:ok, %{id: "m", endpoint: %{host: "h", port: 1}}}
      def start_machine(_), do: :ok
      def stop_machine(_), do: :ok
      def restart_machine(_), do: :ok
      def destroy_machine(_), do: :ok
      def get_status(_), do: {:ok, :started}

      def exec(_id, _cmd) do
        counter = Process.get(:counter)
        n = :counters.get(counter, 1)
        :counters.add(counter, 1, 1)
        if n == 0, do: {:error, :transient}, else: {:ok, "ok\n"}
      end
    end

    setup do
      Process.put(:test_pid, self())
      :ok
    end

    test "invokes openclaw agent --local with the right argv" do
      Process.put(:ask_reply, {:ok, "  answer  \n"})

      assert {:ok, "answer"} = GBrain.ask("mach-x", "what's up?", adapter: AskStub)

      assert_receive {:exec_called,
                      [
                        "openclaw",
                        "agent",
                        "--agent",
                        "main",
                        "--thinking",
                        "minimal",
                        "--timeout",
                        "120",
                        "-m",
                        "what's up?"
                      ]}
    end

    test "trims whitespace from the reply" do
      Process.put(:ask_reply, {:ok, "\n  trimmed  \n"})
      assert {:ok, "trimmed"} = GBrain.ask("mach-x", "hi", adapter: AskStub)
    end

    test "retries once on transient adapter error, then succeeds" do
      counter = :counters.new(1, [])
      Process.put(:counter, counter)

      assert {:ok, "ok"} =
               GBrain.ask("mach-x", "hi", adapter: FlakeStub, sleep: fn _ -> :ok end)

      assert :counters.get(counter, 1) == 2
    end

    test "returns the first error after both attempts fail" do
      Process.put(:ask_reply, {:error, :boom})

      assert {:error, :boom} =
               GBrain.ask("mach-x", "hi", adapter: AskStub, sleep: fn _ -> :ok end)
    end

    test "waits between attempts on retry" do
      counter = :counters.new(1, [])
      Process.put(:counter, counter)

      parent = self()
      slept = fn ms -> send(parent, {:slept, ms}) end

      assert {:ok, "ok"} =
               GBrain.ask("mach-x", "hi",
                 adapter: FlakeStub,
                 sleep: slept,
                 retry_backoff_ms: 1_234
               )

      assert_receive {:slept, 1_234}
    end

    test "honors the :timeout_seconds option" do
      Process.put(:ask_reply, {:ok, "x"})

      assert {:ok, "x"} = GBrain.ask("mach-x", "hi", adapter: AskStub, timeout_seconds: 45)

      assert_receive {:exec_called, argv}
      assert "45" in argv
    end
  end
end
