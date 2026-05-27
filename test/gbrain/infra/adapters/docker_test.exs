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

  describe "exec/3 — :gbrain (legacy v1 default)" do
    test "defaults to --user gbrain when no :as opt is passed", %{agent: agent} do
      # Backwards-compat: callers that don't pass :as get the v1
      # behavior unchanged. The Machines.exec/3 layer is what flips
      # the default to :platform for v2 brains based on image_ref.
      queue(agent, [
        fn ["exec", "--user", "gbrain", "gbrain-alice", "gbrain", "doctor", "--json"] ->
          {:ok, ~s|{"ok":true}|}
        end
      ])

      assert {:ok, ~s|{"ok":true}|} = Docker.exec("gbrain-alice", ["gbrain", "doctor", "--json"])
    end
  end

  describe "exec/3 — :platform (v2 brains, default mothership identity)" do
    test "passes --user platform + HOME=/data/platform", %{agent: agent} do
      # Issue #263 — platform is the mothership identity. HOME is
      # forced so any tooling that reads $HOME lands on the
      # platform-owned subdir, not the symlink default.
      queue(agent, [
        fn args ->
          assert args ==
                   [
                     "exec",
                     "--user",
                     "platform",
                     "--env",
                     "HOME=/data/platform",
                     "gbrain-alice",
                     "cat",
                     "/data/platform/brain-metadata.json"
                   ]

          {:ok, ~s|{"layout_version":"v2"}|}
        end
      ])

      assert {:ok, _} =
               Docker.exec("gbrain-alice", ["cat", "/data/platform/brain-metadata.json"],
                 as: :platform
               )
    end
  end

  describe "exec/3 — :tenant (v2 brains, customer/agent identity)" do
    test "passes --user tenant + HOME=/data/tenant", %{agent: agent} do
      queue(agent, [
        fn args ->
          assert args ==
                   [
                     "exec",
                     "--user",
                     "tenant",
                     "--env",
                     "HOME=/data/tenant",
                     "gbrain-alice",
                     "openclaw",
                     "gateway",
                     "health"
                   ]

          {:ok, "ok"}
        end
      ])

      assert {:ok, "ok"} =
               Docker.exec("gbrain-alice", ["openclaw", "gateway", "health"], as: :tenant)
    end
  end

  describe "exec/3 — :root (v2 brains, rare kernel-y ops)" do
    test "passes --user root", %{agent: agent} do
      queue(agent, [
        fn args ->
          assert args == ["exec", "--user", "root", "gbrain-alice", "ls", "/etc/sudoers.d"]
          {:ok, "platform\n"}
        end
      ])

      assert {:ok, _} =
               Docker.exec("gbrain-alice", ["ls", "/etc/sudoers.d"], as: :root)
    end
  end

  describe "machine_name/1 + volume_name/1" do
    # Both prepend `gbrain-` to the adapter-side name. Single source
    # of truth for "what does this thing get called in Docker."
    test "machine_name prepends gbrain-" do
      assert Docker.machine_name("alice") == "gbrain-alice"
      assert Docker.machine_name("machine-42") == "gbrain-machine-42"
    end

    test "volume_name prepends gbrain-" do
      assert Docker.volume_name("alice") == "gbrain-alice"
    end
  end

  describe "notes_host_port_for/1" do
    test "is host_port_for + 10000 — keeps the gateway and notes ports distinct on the same host" do
      for name <- ["alice", "machine-42", "machine-99"] do
        assert Docker.notes_host_port_for(name) == Docker.host_port_for(name) + 10_000
      end
    end

    test "lands above the gateway range so it can't collide" do
      # gateway: @port_base + rem(_, @port_span) = 18000 + 0..999
      # notes:   gateway + 10_000 = 28_000 + 0..999
      port = Docker.notes_host_port_for("alice")
      assert port >= 28_000 and port < 29_000
    end
  end

  describe "stop_machine/1 + restart_machine/1" do
    test "stop_machine sends `stop`", %{agent: agent} do
      queue(agent, [fn ["stop", "gbrain-alice"] -> {:ok, "gbrain-alice\n"} end])
      assert :ok = Docker.stop_machine("gbrain-alice")
    end

    test "restart_machine sends `restart`", %{agent: agent} do
      queue(agent, [fn ["restart", "gbrain-alice"] -> {:ok, "gbrain-alice\n"} end])
      assert :ok = Docker.restart_machine("gbrain-alice")
    end
  end

  describe "destroy_volume/2" do
    test "sends `volume rm -f`", %{agent: agent} do
      queue(agent, [
        fn ["volume", "rm", "-f", "gbrain-alice"] -> {:ok, "gbrain-alice\n"} end
      ])

      assert :ok = Docker.destroy_volume("gbrain-alice")
    end

    test "missing volume → :ok (idempotent)", %{agent: agent} do
      queue(agent, [
        fn _ -> {:error, "Error: No such volume: gbrain-alice\n"} end
      ])

      assert :ok = Docker.destroy_volume("gbrain-alice")
    end
  end

  describe "endpoint/3" do
    test "renders 127.0.0.1 + per-(name,port) host port" do
      {:ok, %{host: "127.0.0.1", port: gateway}} =
        Docker.endpoint("gbrain-alice", [], 18_789)

      assert gateway == Docker.host_port_for("gbrain-alice")

      {:ok, %{host: "127.0.0.1", port: notes}} =
        Docker.endpoint("gbrain-alice", [], 18_790)

      assert notes == Docker.notes_host_port_for("gbrain-alice")
    end

    test "unknown internal ports get a separate offset range" do
      # Other ports land at host_port + 20000 + rem(port, 1000) so
      # they don't collide with the gateway (host_port) or notes
      # (host_port + 10000) buckets.
      {:ok, %{port: other}} = Docker.endpoint("gbrain-alice", [], 5432)
      gateway = Docker.host_port_for("gbrain-alice")
      assert other == gateway + 20_000 + rem(5432, 1000)
    end
  end

  describe "list_org_apps/0" do
    test "Docker has no app concept — returns {:ok, []}" do
      assert {:ok, []} = Docker.list_org_apps()
    end
  end

  describe "find_machine_for_volume/2" do
    test "not supported in dev — Docker has no per-volume reverse lookup" do
      assert {:error, :not_supported} = Docker.find_machine_for_volume("vol_x", [])
    end
  end

  describe "inspect_machine/2 — parses `docker inspect <id>` JSON" do
    test "running container with valid timestamps → snapshot map", %{agent: agent} do
      body = [
        %{
          "Config" => %{"Image" => "gbrain-runtime:dev"},
          "Image" => "sha256:deadbeef",
          "State" => %{
            "Status" => "running",
            "RestartCount" => 0,
            "ExitCode" => 0,
            "OOMKilled" => false,
            "StartedAt" => "2026-05-19T12:00:00Z",
            "FinishedAt" => "0001-01-01T00:00:00Z"
          }
        }
      ]

      queue(agent, [
        fn args ->
          assert ["inspect", "gbrain-b7"] = args
          {:ok, Jason.encode!(body)}
        end
      ])

      assert {:ok, snapshot} = Docker.inspect_machine("gbrain-b7")
      assert snapshot.state == :started
      assert snapshot.image_ref == "gbrain-runtime:dev"
      assert snapshot.image_digest == "sha256:deadbeef"
      # zero-time FinishedAt should be dropped from events
      refute Enum.any?(snapshot.events, &(&1.type == "exit"))
      # StartedAt is non-zero, so it shows up
      assert Enum.any?(snapshot.events, &(&1.type == "start"))
    end

    test "exited container with OOM kill carries exit_code + oom_killed", %{agent: agent} do
      body = [
        %{
          "Config" => %{"Image" => "gbrain-runtime:dev"},
          "Image" => "sha256:cafe",
          "State" => %{
            "Status" => "exited",
            "RestartCount" => 3,
            "ExitCode" => 137,
            "OOMKilled" => true,
            "StartedAt" => "2026-05-19T11:00:00Z",
            "FinishedAt" => "2026-05-19T11:05:00Z"
          }
        }
      ]

      queue(agent, [fn _ -> {:ok, Jason.encode!(body)} end])

      assert {:ok, %{state: :stopped, restart_count: 3, exit_code: 137, oom_killed: true}} =
               Docker.inspect_machine("gbrain-b8")
    end

    test "container missing → {:ok, :missing snapshot}", %{agent: agent} do
      queue(agent, [fn _ -> {:error, "Error: No such container: gbrain-b9"} end])

      assert {:ok, %{state: :missing, restart_count: 0, events: [], image_ref: nil}} =
               Docker.inspect_machine("gbrain-b9")
    end

    test "empty JSON array → error (no container in result)", %{agent: agent} do
      queue(agent, [fn _ -> {:ok, "[]"} end])

      assert {:error, "docker inspect returned no container"} =
               Docker.inspect_machine("gbrain-bX")
    end

    test "malformed JSON → parse error surfaced", %{agent: agent} do
      queue(agent, [fn _ -> {:ok, "not-json"} end])

      assert {:error, "docker inspect parse: " <> _} = Docker.inspect_machine("gbrain-bX")
    end

    test "unrelated docker error (not missing) → bubbles up", %{agent: agent} do
      queue(agent, [fn _ -> {:error, "Cannot connect to the Docker daemon"} end])

      assert {:error, "Cannot connect to the Docker daemon"} =
               Docker.inspect_machine("gbrain-bX")
    end
  end

  describe "machine_health/2 — parses `.State.Health.Status` JSON" do
    test "healthy → :healthy", %{agent: agent} do
      queue(agent, [
        fn args ->
          assert ["inspect", "--format", "{{json .State.Health}}", "gbrain-b1"] = args
          {:ok, Jason.encode!(%{"Status" => "healthy"}) <> "\n"}
        end
      ])

      assert {:ok, :healthy} = Docker.machine_health("gbrain-b1")
    end

    test "unhealthy / starting / unknown all map cleanly", %{agent: agent} do
      for {status, expected} <- [
            {"unhealthy", :unhealthy},
            {"starting", :starting},
            {"something-new", :unknown}
          ] do
        queue(agent, [
          fn _ -> {:ok, Jason.encode!(%{"Status" => status}) <> "\n"} end
        ])

        assert {:ok, ^expected} = Docker.machine_health("gbrain-b2")
      end
    end

    test "no HEALTHCHECK on the image → docker emits `null` → :unknown", %{agent: agent} do
      # The literal `null\n` shape comes back when an image has no
      # HEALTHCHECK directive (or it hasn't run yet). Treat as unknown,
      # don't error.
      queue(agent, [fn _ -> {:ok, "null\n"} end])
      assert {:ok, :unknown} = Docker.machine_health("gbrain-b3")
    end

    test "decoded but unexpected JSON → :unknown", %{agent: agent} do
      queue(agent, [fn _ -> {:ok, Jason.encode!(%{"NotStatus" => "weird"}) <> "\n"} end])
      assert {:ok, :unknown} = Docker.machine_health("gbrain-b4")
    end

    test "malformed JSON → parse error", %{agent: agent} do
      queue(agent, [fn _ -> {:ok, "not-json"} end])

      assert {:error, "docker inspect health parse failed: " <> _} =
               Docker.machine_health("gbrain-b5")
    end

    test "container missing → :unknown (no health to report)", %{agent: agent} do
      queue(agent, [fn _ -> {:error, "Error: No such container: gbrain-b6"} end])
      assert {:ok, :unknown} = Docker.machine_health("gbrain-b6")
    end

    test "unrelated docker error → bubbles up", %{agent: agent} do
      queue(agent, [fn _ -> {:error, "Cannot connect to the Docker daemon"} end])

      assert {:error, "Cannot connect to the Docker daemon"} =
               Docker.machine_health("gbrain-b7")
    end
  end

  describe "create_machine/2 — kernel posture (#253)" do
    # The Docker adapter looks up `GBrain.Infra.KernelPosture` from
    # the image ref and drops/re-adds caps so dev containers boot
    # under the same kernel fence we want enforced on Fly (where
    # the API doesn't expose the field yet — see
    # `KernelPosture.for_fly/2`). These tests pin that the
    # adapter actually emits the flags, so a future refactor of
    # the `args` builder doesn't silently drop the hardening.

    test "drops ALL caps as the starting point when image resolves to a known runtime",
         %{agent: agent} do
      queue(agent, [
        fn args ->
          # `--cap-drop ALL` MUST appear before any `--cap-add`
          # flags, otherwise the bounding set drops what we just
          # added back.
          drop_idx = Enum.find_index(args, &(&1 == "--cap-drop"))
          assert drop_idx, "expected --cap-drop in argv; got: #{inspect(args)}"
          assert Enum.at(args, drop_idx + 1) == "ALL"

          add_idxs =
            args
            |> Enum.with_index()
            |> Enum.filter(fn {arg, _} -> arg == "--cap-add" end)
            |> Enum.map(fn {_, idx} -> idx end)

          assert add_idxs != []
          assert Enum.min(add_idxs) > drop_idx, "--cap-drop ALL must precede --cap-add flags"

          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice", image: "gbrain-runtime-openclaw:dev")
    end

    test "re-adds the minimum openclaw cap set (empirically discovered 2026-05-27)",
         %{agent: agent} do
      # Pinned by name. Each cap is paired with a real operation
      # in the entrypoint / supervisord / postgres / openclaw
      # boot chain that fails without it. The rationale lives in
      # `lib/gbrain/infra/kernel_posture.ex`; this test just
      # asserts every cap reaches the wire.
      queue(agent, [
        fn args ->
          caps =
            args
            |> Enum.chunk_every(2, 1)
            |> Enum.filter(fn pair -> match?(["--cap-add", _], pair) end)
            |> Enum.map(fn [_, cap] -> cap end)
            |> Enum.sort()

          assert caps == ["CHOWN", "DAC_READ_SEARCH", "KILL", "SETGID", "SETUID"]
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} =
               Docker.create_machine("alice",
                 image: "registry.fly.io/gbrain-runtime-openclaw:latest"
               )
    end

    test "default seccomp profile means NO --security-opt flag (Docker default applies)",
         %{agent: agent} do
      # `docker run` without a `--security-opt seccomp=...` flag
      # already uses Docker's built-in default profile. Passing
      # `seccomp=default.json` would need us to ship the file
      # ourselves. The posture's `:default` setting MUST stay a
      # no-op at the CLI level.
      queue(agent, [
        fn args ->
          refute "--security-opt" in args
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} =
               Docker.create_machine("alice",
                 image: "registry.fly.io/gbrain-runtime-openclaw:latest"
               )
    end

    test "unknown image ref → no kernel flags (back-compat for ad-hoc dev callers)",
         %{agent: agent} do
      # Tests / scripts that call `Docker.create_machine` with a
      # bare unrelated image (e.g. `"nginx:latest"`) get the
      # pre-#253 behavior: no cap-drop. Production callers always
      # pass a real `gbrain-runtime-*` image, so they get the
      # full fence.
      queue(agent, [
        fn args ->
          refute "--cap-drop" in args
          refute "--cap-add" in args
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice", image: "nginx:latest")
    end

    test "legacy gbrain-runtime:dev tag still gets the openclaw posture",
         %{agent: agent} do
      # Before the per-runtime naming convention, the dev image
      # was tagged `gbrain-runtime:dev`. The dev `Docker` adapter
      # still uses that tag as its default. Confirm the legacy
      # ref resolves to the openclaw posture so the dev fleet
      # gets the fence too.
      queue(agent, [
        fn args ->
          assert "--cap-drop" in args
          assert "CHOWN" in args
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} = Docker.create_machine("alice")
    end

    test ":runtime_id opt overrides image-based detection",
         %{agent: agent} do
      # Escape hatch for tests + future runtimes where image-name
      # detection would mis-fire. Explicit beats inferred when
      # both are present.
      queue(agent, [
        fn args ->
          assert "CHOWN" in args
          {:ok, "abc123\n"}
        end
      ])

      assert {:ok, _} =
               Docker.create_machine("alice",
                 image: "nginx:latest",
                 runtime_id: "openclaw"
               )
    end
  end

  describe "kernel_flags_for/2" do
    # Pure function — public-but-undocumented helper exposed for
    # exactly this kind of unit test. Lets us assert the cap
    # plumbing without going through the full create_machine
    # argv builder.

    test "returns empty list when image ref has no runtime id" do
      assert Docker.kernel_flags_for([], "nginx:latest") == []
    end

    test "returns the full openclaw flag set when image resolves" do
      flags = Docker.kernel_flags_for([], "registry.fly.io/gbrain-runtime-openclaw:abc")

      assert Enum.take(flags, 2) == ["--cap-drop", "ALL"]
      assert "--cap-add" in flags
      assert "CHOWN" in flags
      assert "SETUID" in flags
      assert "SETGID" in flags
      assert "KILL" in flags
      assert "DAC_READ_SEARCH" in flags
    end

    test ":runtime_id opt wins over image-based detection" do
      flags = Docker.kernel_flags_for([runtime_id: "openclaw"], "totally-unknown:image")
      assert "CHOWN" in flags
    end
  end
end
