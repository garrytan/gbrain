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

  describe "snapshot_from_machine/1" do
    # The shapes below mirror the actual responses from
    # `GET /v1/apps/<app>/machines/<id>` on Fly, captured during the
    # staging push. Keep them realistic — the classifier downstream
    # depends on the keys we extract here.

    test "extracts state, restart count from exit events, and image" do
      body = %{
        "state" => "started",
        "config" => %{"image" => "registry.fly.io/runtime:abc"},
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
               events: events
             } = Fly.snapshot_from_machine(body)

      assert length(events) == 3
      assert hd(events).type == "start"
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
end
