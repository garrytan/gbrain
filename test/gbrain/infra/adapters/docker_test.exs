defmodule GBrain.Infra.Adapters.DockerTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.Adapters.Docker

  setup do
    {:ok, agent} = Agent.start_link(fn -> [] end)
    stub = fn args -> Agent.get_and_update(agent, fn [h | t] -> {h.(args), t} end) end
    Application.put_env(:gbrain, :docker_runner, stub)
    on_exit(fn -> Application.delete_env(:gbrain, :docker_runner) end)
    %{agent: agent}
  end

  defp queue(agent, responses) do
    Agent.update(agent, fn _ -> responses end)
  end

  describe "create_volume/2" do
    test "creates a named volume tagged with gbrain.kind=volume", %{agent: agent} do
      queue(agent, [
        fn args ->
          assert hd(args) == "volume"
          assert "gbrain-alice" in args
          assert "--label" in args
          assert "gbrain.kind=volume" in args
          {:ok, "gbrain-alice\n"}
        end
      ])

      assert {:ok, %{id: "gbrain-alice"}} = Docker.create_volume("alice")
    end

    test "passes caller-supplied labels through to docker", %{agent: agent} do
      queue(agent, [
        fn args ->
          assert "app=gbrain" in args
          assert "gbrain.harness_id=42" in args
          assert "gbrain.kind=volume" in args
          {:ok, "gbrain-alice\n"}
        end
      ])

      assert {:ok, _} =
               Docker.create_volume("alice",
                 labels: [{"app", "gbrain"}, {"gbrain.harness_id", "42"}]
               )
    end
  end

  describe "create_machine/2" do
    test "runs a container with mounted volume, port publish, and gbrain.kind=machine label",
         %{agent: agent} do
      queue(agent, [
        fn args ->
          assert "run" == hd(args)
          assert "--name" in args
          assert "gbrain-alice" in args
          assert "gbrain-runtime:dev" in args
          assert "--label" in args
          assert "gbrain.kind=machine" in args
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, %{id: "gbrain-alice", endpoint: %{host: "127.0.0.1", port: port}}} =
               Docker.create_machine("alice")

      assert port >= 18_000 and port < 19_000
    end

    test "binds host port to 127.0.0.1 (not 0.0.0.0) and maps to container's gateway port",
         %{agent: agent} do
      queue(agent, [
        fn args ->
          # Port-map flag must be `127.0.0.1:<host>:18789` — host loopback only,
          # gateway port (18789) on the container side. Other docker tenants
          # on the same host can't reach it because the publish is bound to
          # the host's loopback interface.
          assert Enum.any?(args, fn arg ->
                   is_binary(arg) and
                     String.starts_with?(arg, "127.0.0.1:") and
                     String.ends_with?(arg, ":18789")
                 end),
                 "expected port-map of shape 127.0.0.1:<host>:18789 in args; got: #{inspect(args)}"

          # And explicitly NOT a public publish (no host-IP-less form).
          refute Enum.any?(args, fn arg ->
                   is_binary(arg) and Regex.match?(~r/^\d+:18789$/, arg)
                 end),
                 "port-map must be bound to host loopback, not the wildcard interface"

          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice")
    end

    test "also publishes the notes port (18790) bound to loopback",
         %{agent: agent} do
      # Sibling assertion to the gateway port-map test. Adding a port
      # to the runtime image without publishing it on the Docker side
      # leaves the mothership's HTTP client unable to reach it — same
      # bug shape as the missing flycast service block on Fly. Lock
      # both ports so a future drift fails this test before reaching
      # the notes UI.
      queue(agent, [
        fn args ->
          assert Enum.any?(args, fn arg ->
                   is_binary(arg) and
                     String.starts_with?(arg, "127.0.0.1:") and
                     String.ends_with?(arg, ":18790")
                 end),
                 "expected port-map of shape 127.0.0.1:<host>:18790 in args; got: #{inspect(args)}"

          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice")
    end

    test "passes caller-supplied labels through to docker", %{agent: agent} do
      queue(agent, [
        fn args ->
          assert "app=gbrain" in args
          assert "gbrain.harness_id=42" in args
          assert "gbrain.kind=machine" in args
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} =
               Docker.create_machine("alice",
                 labels: [{"app", "gbrain"}, {"gbrain.harness_id", "42"}]
               )
    end

    test "is idempotent when container already exists", %{agent: agent} do
      queue(agent, [
        fn _ -> {:error, "docker: Error response: name \"gbrain-alice\" is already in use"} end,
        fn ["start", "gbrain-alice"] -> {:ok, "gbrain-alice\n"} end
      ])

      assert {:ok, %{id: "gbrain-alice"}} = Docker.create_machine("alice")
    end

    test "applies --cpus from the size opt", %{agent: agent} do
      # Fly's `shared-cpu-2x` plan field flows through to Docker as
      # `--cpus 2`. Without this, dev containers eat whatever Colima
      # feels like, masking CPU pressure that hits in prod.
      queue(agent, [
        fn args ->
          assert "--cpus" in args
          # The flag value should be `"2"` (a string, since args are
          # built as strings for System.cmd).
          assert Enum.at(args, Enum.find_index(args, &(&1 == "--cpus")) + 1) == "2"
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice", size: "shared-cpu-2x")
    end

    test "applies --memory from the memory_mb opt", %{agent: agent} do
      # The whole point of plumbing this through dev is to catch OOM
      # before it hits prod. `memory_mb: 4096` must become a hard
      # `--memory 4096m` cap that triggers Docker's OOM-killer.
      queue(agent, [
        fn args ->
          assert "--memory" in args
          assert Enum.at(args, Enum.find_index(args, &(&1 == "--memory")) + 1) == "4096m"
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice", memory_mb: 4096)
    end

    test "omits --cpus / --memory when the opts are unset", %{agent: agent} do
      # Backwards compat: a caller that doesn't pass size/memory_mb
      # (e.g. older tests, ad-hoc provision calls) gets the prior
      # behavior — no Docker resource cap, container runs against
      # Colima's defaults.
      queue(agent, [
        fn args ->
          refute "--cpus" in args
          refute "--memory" in args
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice")
    end
  end

  describe "cpu_flags_for_size/1" do
    test "shared-cpu-Nx → --cpus N" do
      assert Docker.cpu_flags_for_size("shared-cpu-1x") == ["--cpus", "1"]
      assert Docker.cpu_flags_for_size("shared-cpu-2x") == ["--cpus", "2"]
      assert Docker.cpu_flags_for_size("shared-cpu-8x") == ["--cpus", "8"]
    end

    test "performance-Nx → --cpus N" do
      # Performance and shared sizes map to the same Docker quota
      # — Docker has no concept of "dedicated CPU." The dev-parity
      # claim is about hitting CPU limits, not about distinguishing
      # CPU class.
      assert Docker.cpu_flags_for_size("performance-1x") == ["--cpus", "1"]
      assert Docker.cpu_flags_for_size("performance-4x") == ["--cpus", "4"]
    end

    test "bare integer string works (defensive against future plan shapes)" do
      assert Docker.cpu_flags_for_size("2") == ["--cpus", "2"]
    end

    test "nil / empty / garbage / zero → no flag" do
      assert Docker.cpu_flags_for_size(nil) == []
      assert Docker.cpu_flags_for_size("") == []
      assert Docker.cpu_flags_for_size("nonsense") == []
      # Zero is treated as garbage — no useful container has 0 CPUs,
      # and Docker would reject `--cpus 0` anyway.
      assert Docker.cpu_flags_for_size("shared-cpu-0x") == []
      assert Docker.cpu_flags_for_size("0") == []
    end
  end

  describe "mem_flags_for_memory_mb/1" do
    test "positive integer → --memory <N>m" do
      assert Docker.mem_flags_for_memory_mb(512) == ["--memory", "512m"]
      assert Docker.mem_flags_for_memory_mb(4096) == ["--memory", "4096m"]
    end

    test "nil / zero / negative → no flag" do
      assert Docker.mem_flags_for_memory_mb(nil) == []
      assert Docker.mem_flags_for_memory_mb(0) == []
      assert Docker.mem_flags_for_memory_mb(-1) == []
    end
  end

  describe "host_port_for/1" do
    test "is deterministic for the same slug" do
      assert Docker.host_port_for("alice") == Docker.host_port_for("alice")
    end

    test "falls within the reserved port range" do
      for slug <- ["a", "bob", "charlie-inc", "x-42"] do
        p = Docker.host_port_for(slug)
        assert p >= 18_000 and p < 19_000
      end
    end
  end

  describe "get_status/1" do
    test "reports :started for running", %{agent: agent} do
      queue(agent, [fn ["inspect" | _] -> {:ok, "running\n"} end])
      assert {:ok, :started} = Docker.get_status("gbrain-alice")
    end

    test "reports :stopped for exited", %{agent: agent} do
      queue(agent, [fn _ -> {:ok, "exited\n"} end])
      assert {:ok, :stopped} = Docker.get_status("gbrain-alice")
    end

    test "reports :missing when container does not exist", %{agent: agent} do
      queue(agent, [fn _ -> {:error, "Error: No such object: gbrain-alice"} end])
      assert {:ok, :missing} = Docker.get_status("gbrain-alice")
    end
  end

  describe "start_machine/1" do
    test "is idempotent on already-running containers", %{agent: agent} do
      queue(agent, [
        fn ["start", "gbrain-alice"] -> {:ok, "gbrain-alice\n"} end,
        fn ["start", "gbrain-alice"] -> {:ok, "gbrain-alice\n"} end
      ])

      assert :ok = Docker.start_machine("gbrain-alice")
      assert :ok = Docker.start_machine("gbrain-alice")
    end
  end

  describe "destroy_machine/1" do
    test "forces removal", %{agent: agent} do
      queue(agent, [
        fn ["rm", "-f", "gbrain-alice"] -> {:ok, "gbrain-alice\n"} end
      ])

      assert :ok = Docker.destroy_machine("gbrain-alice")
    end
  end

  describe "exec/2" do
    test "passes --user gbrain so writes match the supervised workload's uid", %{agent: agent} do
      queue(agent, [
        fn ["exec", "--user", "gbrain", "gbrain-alice", "gbrain", "doctor", "--json"] ->
          {:ok, ~s|{"ok":true}|}
        end
      ])

      assert {:ok, ~s|{"ok":true}|} = Docker.exec("gbrain-alice", ["gbrain", "doctor", "--json"])
    end
  end
end
