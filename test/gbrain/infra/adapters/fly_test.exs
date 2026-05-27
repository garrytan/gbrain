defmodule GBrain.Infra.Adapters.FlyTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.Adapters.Fly

  describe "wrap_exec/2 — :gbrain (legacy v1 brains)" do
    test "prepends runuser -u gbrain -- env HOME=/data" do
      # `env HOME=/data` is load-bearing: see invariant #3 in
      # docs/runbooks/harness-runtime-invariants.md. Without it, runuser
      # resets HOME to /home/gbrain and the openclaw CLI reads
      # config from the wrong directory.
      assert Fly.wrap_exec(["openclaw", "gateway", "health"], :gbrain) ==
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

      assert Fly.wrap_exec(cmd, :gbrain) ==
               ["runuser", "-u", "gbrain", "--", "env", "HOME=/data" | cmd]
    end

    test "works on a single-element command" do
      assert Fly.wrap_exec(["true"], :gbrain) ==
               ["runuser", "-u", "gbrain", "--", "env", "HOME=/data", "true"]
    end

    test "wrap_exec_as_gbrain/1 still works (deprecated alias)" do
      assert Fly.wrap_exec_as_gbrain(["true"]) == Fly.wrap_exec(["true"], :gbrain)
    end
  end

  describe "wrap_exec/2 — :platform (v2 brains, default mothership identity)" do
    test "prepends runuser -u platform -- env HOME=/data/platform" do
      # Platform is the mothership identity on v2 brains (issue #263).
      # HOME=/data/platform is where mothership-owned config (incl.
      # brain-metadata.json) lives.
      assert Fly.wrap_exec(["cat", "/data/platform/brain-metadata.json"], :platform) ==
               [
                 "runuser",
                 "-u",
                 "platform",
                 "--",
                 "env",
                 "HOME=/data/platform",
                 "cat",
                 "/data/platform/brain-metadata.json"
               ]
    end
  end

  describe "wrap_exec/2 — :tenant (v2 brains, customer/agent identity)" do
    test "prepends runuser -u tenant -- env HOME=/data/tenant" do
      # Tenant is where openclaw + postgres run via supervisord; its
      # state lives at /data/tenant/.openclaw + /data/tenant/.gbrain.
      assert Fly.wrap_exec(["openclaw", "gateway", "health"], :tenant) ==
               [
                 "runuser",
                 "-u",
                 "tenant",
                 "--",
                 "env",
                 "HOME=/data/tenant",
                 "openclaw",
                 "gateway",
                 "health"
               ]
    end
  end

  describe "wrap_exec/2 — :root (v2 brains, rare kernel-y ops)" do
    test "returns the command unchanged (Fly exec already runs as root)" do
      # Fly's Machines API exec runs as the container's default user,
      # which is root in our image. No setuid needed.
      assert Fly.wrap_exec(["chmod", "0755", "/etc/sudoers.d/platform"], :root) ==
               ["chmod", "0755", "/etc/sudoers.d/platform"]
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

    test "accepts env entries in both {k, v} tuple and [k, v] list form" do
      # Fly's `env` config wants a map. Internally `env_to_map/1` accepts
      # either tuple-pairs or two-element lists — both shapes show up in
      # callers, and exercising both pins the list-form clause that
      # would otherwise be uncovered.
      opts = [
        image: "x:latest",
        size: "shared-cpu-1x",
        memory_mb: 1024,
        env: [{"FROM_TUPLE", "1"}, ["FROM_LIST", "2"]]
      ]

      assert %{"config" => %{"env" => env}} =
               Fly.build_create_machine_body("brain-7", opts)

      assert env == %{"FROM_TUPLE" => "1", "FROM_LIST" => "2"}
    end
  end

  describe "build_create_machine_body/2 — required-opt errors" do
    @opts [
      image: "registry.fly.io/runtime:latest",
      size: "shared-cpu-1x",
      memory_mb: 1024
    ]

    test "raises when :size is missing" do
      assert_raise RuntimeError, ~r/:size opt is required/, fn ->
        Fly.build_create_machine_body("brain-1", Keyword.delete(@opts, :size))
      end
    end

    test "raises when :memory_mb is missing" do
      assert_raise RuntimeError, ~r/:memory_mb opt is required/, fn ->
        Fly.build_create_machine_body("brain-1", Keyword.delete(@opts, :memory_mb))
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

  describe "compose_image_ref/2" do
    test "appends the digest to the requested image" do
      assert Fly.compose_image_ref("registry.fly.io/runtime:latest", "sha256:abc") ==
               "registry.fly.io/runtime:latest@sha256:abc"
    end

    test "is idempotent — re-running on a composite string does not double-append" do
      # The backfill task may feed a row whose `image_ref` already
      # carries the digest (operator re-ran the task). Composing
      # against the same digest must return the input verbatim,
      # otherwise we'd silently corrupt the row into
      # `:tag@sha256:abc@sha256:abc`.
      input = "registry.fly.io/runtime:latest@sha256:abc"
      assert Fly.compose_image_ref(input, "sha256:abc") == input
    end

    test "returns the requested string when digest is nil" do
      assert Fly.compose_image_ref("registry.fly.io/runtime:latest", nil) ==
               "registry.fly.io/runtime:latest"
    end

    test "returns the digest alone when the requested image is nil" do
      assert Fly.compose_image_ref(nil, "sha256:abc") == "sha256:abc"
    end

    test "returns nil when both inputs are nil" do
      assert Fly.compose_image_ref(nil, nil) == nil
    end
  end

  describe "image_ref_from_create_response/1" do
    test "extracts requested + digest from a realistic Fly create response" do
      body = %{
        "id" => "mach_new",
        "config" => %{"image" => "registry.fly.io/runtime:latest"},
        "image_ref" => %{
          "registry" => "registry.fly.io",
          "repository" => "runtime",
          "tag" => "latest",
          "digest" => "sha256:c7ceecc7"
        }
      }

      assert Fly.image_ref_from_create_response(body) ==
               "registry.fly.io/runtime:latest@sha256:c7ceecc7"
    end

    test "returns the requested image when no digest is resolved yet" do
      body = %{
        "id" => "mach_new",
        "config" => %{"image" => "registry.fly.io/runtime:latest"}
      }

      assert Fly.image_ref_from_create_response(body) == "registry.fly.io/runtime:latest"
    end

    test "returns nil for an empty body" do
      assert Fly.image_ref_from_create_response(%{}) == nil
    end

    test "returns nil for a non-map response" do
      assert Fly.image_ref_from_create_response(nil) == nil
      assert Fly.image_ref_from_create_response("oops") == nil
    end
  end

  describe "build_create_machine_body/2 — kernel posture (#253)" do
    # Today's Fly Machines API doesn't expose capability/seccomp/
    # readonly fields, so the kernel posture is a documented
    # no-op on the wire — the body is unchanged. These tests pin
    # that contract so a future PR adding the body merge has a
    # single place to flip the assertions (and so a regression
    # that silently mangles the body is caught loudly).
    @opts [
      image: "registry.fly.io/gbrain-runtime-openclaw:abc",
      size: "shared-cpu-1x",
      memory_mb: 1024
    ]

    test "openclaw image: body stays identical to the un-postured shape" do
      body = Fly.build_create_machine_body("brain-1", @opts)

      # Hard-pinned key set. If a future Fly release lights up
      # `init.security` (or similar), this assertion fails and
      # the implementor knows to update both the production code
      # AND this test together.
      assert Map.keys(body) |> Enum.sort() == ["config", "name", "region"]
      assert Map.keys(body["config"]) |> Enum.sort() == ["env", "guest", "image", "services"]
    end

    test "unknown image ref: body still well-formed (no-runtime path)" do
      body =
        Fly.build_create_machine_body(
          "brain-1",
          Keyword.put(@opts, :image, "nginx:latest")
        )

      assert is_map(body["config"])
      assert body["config"]["image"] == "nginx:latest"
    end

    test ":runtime_id opt also flows through cleanly as a no-op today" do
      # When Fly exposes the capability knob, this is the opt the
      # caller will use to drive runtime selection explicitly
      # (escape hatch for runtimes whose image name doesn't
      # match the convention). Until then it's a contract-only
      # accept.
      body =
        Fly.build_create_machine_body(
          "brain-1",
          @opts ++ [runtime_id: "openclaw"]
        )

      assert is_map(body["config"])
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

    test "drops events whose timestamp is out of DateTime range" do
      # Timestamps past year 9999 trip DateTime.from_unix's bounds
      # check. The parser drops them rather than letting the failure
      # bubble up. (Defensive — Fly has no realistic reason to ever
      # send one, but the snapshot must not crash on garbage.)
      body = %{
        "state" => "started",
        "events" => [
          %{"type" => "bogus", "timestamp" => 253_402_300_801_000},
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

  describe "endpoint/3" do
    # Pure URL-building from machine + port. Doesn't hit the network.
    # Used by `Machines.http_*` to resolve a flycast address for every
    # mothership → tenant call.

    test "builds <app>.flycast as the host" do
      assert {:ok, %{host: "gbrain-app-42.flycast", port: 18_789}} =
               Fly.endpoint("gbrain-machine-42", [app_name: "gbrain-app-42"], 18_789)
    end

    test "passes the requested port through verbatim" do
      for port <- [18_789, 18_790, 1, 65_535] do
        assert {:ok, %{port: ^port}} =
                 Fly.endpoint("gbrain-machine-1", [app_name: "gbrain-app-1"], port)
      end
    end

    test "raises if :app_name opt is missing — no fallback that could land on the wrong tenant" do
      # The adapter refuses to guess an app name from anywhere; the
      # caller has to pass it explicitly. Prevents a routing bug from
      # silently landing requests at the wrong tenant.
      assert_raise RuntimeError, ~r/missing :app_name/, fn ->
        Fly.endpoint("gbrain-machine-1", [], 18_789)
      end
    end
  end

  describe "volume_name/1" do
    # Fly volume names disallow dashes; we replace with underscores
    # AND prefix `gbrain_` so volumes are distinguishable from any
    # other volume in the org's namespace.

    test "prefixes with gbrain_ and replaces dashes with underscores" do
      assert Fly.volume_name("gbrain-machine-42") == "gbrain_gbrain_machine_42"
    end

    test "leaves underscore-only names unchanged after the prefix" do
      assert Fly.volume_name("already_snake_case") == "gbrain_already_snake_case"
    end

    test "is idempotent-shaped — running it on a result wouldn't double-prefix" do
      # We're documenting the call site contract: callers pass the
      # adapter-side machine name, not a previously-mangled volume id.
      # If you call volume_name on a volume_name's output, you get
      # double-prefixed — which is intentional, callers shouldn't.
      assert Fly.volume_name(Fly.volume_name("foo")) == "gbrain_gbrain_foo"
    end
  end

  describe "classify_drift/2" do
    # Pure bucketer: take the live `gbrain-app-*` names + the
    # mothership's known machine_ids, return per-category diffs.

    setup do
      prior = Application.get_env(:gbrain, :fly, [])
      on_exit(fn -> Application.put_env(:gbrain, :fly, prior) end)
      :ok
    end

    test "tenant app with no DB row → orphan" do
      result = Fly.classify_drift(["gbrain-app-42", "gbrain-app-7"], [42])

      assert "gbrain-app-7" in result.orphans
      refute "gbrain-app-42" in result.orphans
    end

    test "DB row with no matching app → missing" do
      result = Fly.classify_drift(["gbrain-app-1"], [1, 2, 3])

      assert %{name: "gbrain-app-2", machine_id: 2} in result.missing
      assert %{name: "gbrain-app-3", machine_id: 3} in result.missing
    end

    test "non-tenant apps land in :unknown unless allow-listed" do
      Application.put_env(:gbrain, :fly, allowlisted_apps: ["gbrain-staging"])

      result =
        Fly.classify_drift(
          ["gbrain-app-1", "gbrain-staging", "registry-something"],
          [1]
        )

      assert "gbrain-staging" not in result.unknown
      assert "registry-something" in result.unknown
    end

    test "clean fleet (DB ↔ live perfectly aligned) → empty buckets" do
      result = Fly.classify_drift(["gbrain-app-1", "gbrain-app-2"], [1, 2])

      assert result.orphans == []
      assert result.missing == []
    end

    test "empty live + empty known → empty buckets" do
      assert %{orphans: [], missing: [], unknown: []} = Fly.classify_drift([], [])
    end
  end
end
