defmodule GBrain.Infra.Adapters.FlyTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.Adapters.Fly

  describe "wrap_exec_as_gbrain/1" do
    test "prepends runuser -u gbrain -- env HOME=/data" do
      # `env HOME=/data` is load-bearing: see invariant #3 in
      # docs/runbooks/brain-runtime-invariants.md. Without it, runuser
      # resets HOME to /home/gbrain and the openclaw CLI reads
      # config from the wrong directory.
      assert Fly.wrap_exec_as_gbrain(["openclaw", "gateway", "health"]) ==
               [
                 "runuser",
                 "-u",
                 "gbrain",
                 "--",
                 "env",
                 "HOME=/data",
                 "openclaw",
                 "gateway",
                 "health"
               ]
    end

    test "preserves the original argv exactly (no quoting/escaping)" do
      cmd = ["bash", "-lc", "echo $HOME && ls -la"]

      assert Fly.wrap_exec_as_gbrain(cmd) ==
               ["runuser", "-u", "gbrain", "--", "env", "HOME=/data" | cmd]
    end

    test "works on a single-element command" do
      assert Fly.wrap_exec_as_gbrain(["true"]) ==
               ["runuser", "-u", "gbrain", "--", "env", "HOME=/data", "true"]
    end
  end

  describe "parse_fly_size!/1" do
    test "splits Fly's shorthand into cpu_kind + cpus" do
      assert Fly.parse_fly_size!("shared-cpu-2x") == %{"cpu_kind" => "shared", "cpus" => 2}
      assert Fly.parse_fly_size!("shared-cpu-1x") == %{"cpu_kind" => "shared", "cpus" => 1}

      assert Fly.parse_fly_size!("performance-cpu-4x") == %{
               "cpu_kind" => "performance",
               "cpus" => 4
             }
    end

    test "raises with a useful message for malformed sizes" do
      assert_raise RuntimeError, ~r/invalid plan.fly.size/, fn ->
        Fly.parse_fly_size!("dedicated-cpu-2x")
      end

      assert_raise RuntimeError, ~r/invalid plan.fly.size/, fn ->
        Fly.parse_fly_size!("shared-cpu")
      end

      assert_raise RuntimeError, ~r/invalid plan.fly.size/, fn ->
        Fly.parse_fly_size!("")
      end
    end
  end

  describe "build_create_machine_body/2" do
    # Pinned-by-name test of the create-machine JSON body. The
    # services list is the contract Fly's proxy reads — every port
    # the container listens on internally needs a matching service
    # entry, or flycast silently drops traffic. We learned this the
    # painful way when the notes server (18790) was added to the
    # runtime image without a corresponding service block. Lock in
    # *both* declared services so a future drift fails this test
    # before reaching the platform.
    @opts [
      app: "gbrain-tenant-staging-7",
      image: "registry.fly.io/runtime-openclaw:abc",
      size: "shared-cpu-2x",
      memory_mb: 4096,
      env: [{"BRAIN_ID", "7"}],
      volume_id: "vol_abc",
      region: "ord"
    ]

    test "declares both gateway and notes ports as services" do
      body = Fly.build_create_machine_body("brain-7", @opts)

      services = body["config"]["services"]
      assert is_list(services)

      ports =
        Enum.map(services, fn s ->
          {s["internal_port"], hd(s["ports"])["port"], s["protocol"]}
        end)
        |> Enum.sort()

      assert ports == [{18_789, 18_789, "tcp"}, {18_790, 18_790, "tcp"}]
    end

    test "includes the volume mount when :volume_id is given" do
      body = Fly.build_create_machine_body("brain-7", @opts)
      assert body["config"]["mounts"] == [%{"volume" => "vol_abc", "path" => "/data"}]
    end

    test "omits mounts entirely when :volume_id is nil" do
      opts = Keyword.delete(@opts, :volume_id)
      body = Fly.build_create_machine_body("brain-7", opts)
      refute Map.has_key?(body["config"], "mounts")
    end

    test "splits Fly size shorthand into cpu_kind + cpus + memory_mb" do
      body = Fly.build_create_machine_body("brain-7", @opts)

      assert body["config"]["guest"] == %{
               "cpu_kind" => "shared",
               "cpus" => 2,
               "memory_mb" => 4096
             }
    end

    test "raises with a clear message when image is missing" do
      assert_raise RuntimeError, ~r/:image opt is required/, fn ->
        Fly.build_create_machine_body("brain-7", Keyword.delete(@opts, :image))
      end
    end
  end

  describe "build_create_machine_body/2 — health checks" do
    @opts [
      image: "registry.fly.io/gbrain-runtime-openclaw:latest",
      size: "shared-cpu-1x",
      memory_mb: 1024
    ]

    test "no :health_check_path → no checks block on the gateway service" do
      %{"config" => %{"services" => [gateway, _notes]}} =
        Fly.build_create_machine_body("brain-1", @opts)

      refute Map.has_key?(gateway, "checks")
    end

    test ":health_check_path adds an HTTP check on the gateway service" do
      %{"config" => %{"services" => [gateway, _notes]}} =
        Fly.build_create_machine_body(
          "brain-1",
          @opts ++ [health_check_path: "/health"]
        )

      assert [
               %{
                 "type" => "http",
                 "method" => "GET",
                 "path" => "/health",
                 "interval" => "15s",
                 "timeout" => "3s",
                 "grace_period" => "30s"
               }
             ] = gateway["checks"]
    end

    test "empty :health_check_path is treated as nil" do
      %{"config" => %{"services" => [gateway, _]}} =
        Fly.build_create_machine_body("brain-1", @opts ++ [health_check_path: ""])

      refute Map.has_key?(gateway, "checks")
    end
  end

  describe "snapshot_from_machine/1" do
    # The shapes below mirror the actual responses from
    # `GET /v1/apps/<app>/machines/<id>` on Fly, captured during the
    # staging push. Keep them realistic — the classifier downstream
    # depends on the keys we extract here.

    test "extracts state, restart count from exit events, and image" do
      body = %{
        "state" => "started",
        "config" => %{"image" => "registry.fly.io/runtime:abc"},
        "image_ref" => %{
          "registry" => "registry.fly.io",
          "repository" => "runtime",
          "tag" => "abc",
          "digest" => "sha256:deadbeef"
        },
        "events" => [
          %{
            "type" => "start",
            "status" => "started",
            "timestamp" => 1_714_323_727_500
          },
          %{
            "type" => "exit",
            "status" => "stopped",
            "timestamp" => 1_714_323_727_300,
            "request" => %{
              "exit_event" => %{"exit_code" => 1, "oom_killed" => false}
            }
          },
          %{
            "type" => "launch",
            "status" => "created",
            "timestamp" => 1_714_323_700_000
          }
        ]
      }

      assert %{
               state: :started,
               restart_count: 1,
               image_ref: "registry.fly.io/runtime:abc",
               image_digest: "sha256:deadbeef",
               events: events
             } = Fly.snapshot_from_machine(body)

      assert length(events) == 3
      assert hd(events).type == "start"
    end

    test "image_digest comes from image_ref.digest, not config.image — that's the immutable identity" do
      body = %{
        "state" => "started",
        # config.image asks for `:latest` — mutable
        "config" => %{"image" => "registry.fly.io/gbrain-runtime-openclaw:latest"},
        # image_ref.digest is the SHA Fly actually pulled — immutable
        "image_ref" => %{
          "tag" => "latest",
          "digest" => "sha256:c7ceecc7"
        },
        "events" => []
      }

      assert %{
               image_ref: "registry.fly.io/gbrain-runtime-openclaw:latest",
               image_digest: "sha256:c7ceecc7"
             } = Fly.snapshot_from_machine(body)
    end

    test "image_digest is nil when image_ref is missing (e.g. machine not yet booted)" do
      body = %{
        "state" => "created",
        "config" => %{"image" => "registry.fly.io/runtime:abc"},
        "events" => []
      }

      assert %{image_digest: nil} = Fly.snapshot_from_machine(body)
    end

    test "no launch in window means we still count exits (conservative)" do
      body = %{
        "state" => "started",
        "events" => [
          %{
            "type" => "exit",
            "status" => "stopped",
            "timestamp" => 1_714_323_727_300,
            "request" => %{"exit_event" => %{"exit_code" => 1, "oom_killed" => false}}
          },
          %{
            "type" => "exit",
            "status" => "stopped",
            "timestamp" => 1_714_323_700_000,
            "request" => %{"exit_event" => %{"exit_code" => 1, "oom_killed" => false}}
          }
        ]
      }

      assert %{restart_count: 2} = Fly.snapshot_from_machine(body)
    end

    test "OOM-killed exit propagates oom_killed: true" do
      body = %{
        "state" => "started",
        "events" => [
          %{
            "type" => "exit",
            "status" => "stopped",
            "timestamp" => 1_714_323_727_300,
            "request" => %{"exit_event" => %{"exit_code" => 137, "oom_killed" => true}}
          }
        ]
      }

      assert %{oom_killed: true, exit_code: 137} = Fly.snapshot_from_machine(body)
    end

    test "drops events with non-integer timestamps rather than crashing" do
      body = %{
        "state" => "started",
        "events" => [
          %{"type" => "noise", "timestamp" => "not-a-time"},
          %{"type" => "start", "timestamp" => 1_714_323_727_500}
        ]
      }

      assert %{events: [event]} = Fly.snapshot_from_machine(body)
      assert event.type == "start"
    end

    test "stopped state with no events is rendered cleanly" do
      body = %{"state" => "stopped", "events" => []}

      assert %{state: :stopped, restart_count: 0, events: []} =
               Fly.snapshot_from_machine(body)
    end

    test "destroyed state collapses to :missing" do
      assert %{state: :missing} =
               Fly.snapshot_from_machine(%{"state" => "destroyed", "events" => []})
    end
  end

  describe "parse_machine_health/1" do
    test "all checks passing → :healthy" do
      body = %{
        "checks" => [
          %{"name" => "http", "status" => "passing"},
          %{"name" => "tcp", "status" => "passing"}
        ]
      }

      assert :healthy = Fly.parse_machine_health(body)
    end

    test "any critical check → :unhealthy" do
      body = %{
        "checks" => [
          %{"name" => "http", "status" => "passing"},
          %{"name" => "tcp", "status" => "critical"}
        ]
      }

      assert :unhealthy = Fly.parse_machine_health(body)
    end

    test "warning is treated as unhealthy (be conservative)" do
      body = %{"checks" => [%{"name" => "http", "status" => "warning"}]}
      assert :unhealthy = Fly.parse_machine_health(body)
    end

    test "starting takes precedence over passing in mixed states" do
      body = %{
        "checks" => [
          %{"name" => "http", "status" => "passing"},
          %{"name" => "tcp", "status" => "starting"}
        ]
      }

      assert :starting = Fly.parse_machine_health(body)
    end

    test "no checks array → :unknown (image misconfig)" do
      assert :unknown = Fly.parse_machine_health(%{"state" => "started"})
    end

    test "empty checks array → :unknown" do
      assert :unknown = Fly.parse_machine_health(%{"checks" => []})
    end

    test "unknown status string → :unknown" do
      body = %{"checks" => [%{"name" => "http", "status" => "weird-new-state"}]}
      assert :unknown = Fly.parse_machine_health(body)
    end
  end
end
