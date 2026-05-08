defmodule GBrain.Harnesses.ComputeHealthTest do
  @moduledoc """
  `Harnesses.classify_compute_health/2` is a pure function over an
  adapter snapshot. We exercise every branch directly here so the
  diagnostic UI's behaviour is pinned independently of the adapter
  test suites.
  """

  use ExUnit.Case, async: true

  alias GBrain.Harnesses

  @now ~U[2026-04-28 18:00:00Z]

  defp event(type, seconds_ago, opts) do
    %{
      type: type,
      status: type,
      timestamp: DateTime.add(@now, -seconds_ago, :second),
      exit_code: Keyword.get(opts, :exit_code),
      oom_killed: Keyword.get(opts, :oom_killed, false)
    }
  end

  defp snap(state, events, opts \\ []) do
    %{
      state: state,
      restart_count: Keyword.get(opts, :restart_count, 0),
      events: events,
      image_ref: Keyword.get(opts, :image_ref, "registry.fly.io/runtime:test"),
      exit_code: Keyword.get(opts, :exit_code),
      oom_killed: Keyword.get(opts, :oom_killed, false)
    }
  end

  describe "classify_compute_health/2" do
    test "started + no recent crashes is :ok" do
      assert {:ok, details} = Harnesses.classify_compute_health(snap(:started, []), @now)
      assert details.restart_count == 0
      assert details.image_ref == "registry.fly.io/runtime:test"
    end

    test "three exits in the rolling window flips to :crash_looping" do
      events = [
        event("exit", 10, exit_code: 1),
        event("exit", 60, exit_code: 1),
        event("exit", 110, exit_code: 1)
      ]

      assert {:crash_looping, details} =
               Harnesses.classify_compute_health(snap(:started, events, restart_count: 3), @now)

      assert details.restart_count == 3
      assert details.cap_reached == false
      assert details.exit_code == 1
      assert details.last_event.type == "exit"
    end

    test "exits older than the rolling window do not trip crash_looping" do
      events = [
        event("exit", 10, exit_code: 1),
        event("exit", 60, exit_code: 1),
        # 10 minutes ago — outside the 5-minute window
        event("exit", 600, exit_code: 1)
      ]

      assert {:ok, _} = Harnesses.classify_compute_health(snap(:started, events), @now)
    end

    test "restart_count >= 10 surfaces cap_reached on crash_looping" do
      events =
        for n <- 1..5 do
          event("exit", n * 5, exit_code: 1)
        end

      assert {:crash_looping, details} =
               Harnesses.classify_compute_health(
                 snap(:started, events, restart_count: 10),
                 @now
               )

      assert details.cap_reached == true
    end

    test "OOM-killed exit propagates oom_killed to the diagnosis details" do
      events = [
        event("exit", 5, exit_code: 137, oom_killed: true),
        event("exit", 30, exit_code: 137, oom_killed: true),
        event("exit", 60, exit_code: 137, oom_killed: true)
      ]

      assert {:crash_looping, %{oom_killed: true}} =
               Harnesses.classify_compute_health(snap(:started, events), @now)
    end

    test "stopped state is :stopped, not :error" do
      events = [event("exit", 30, exit_code: 0)]

      assert {:stopped, details} = Harnesses.classify_compute_health(snap(:stopped, events), @now)
      assert details.last_event.exit_code == 0
      assert details.since != nil
    end

    test ":missing snapshot is :missing" do
      assert {:missing, %{reason: :machine_not_in_provider}} =
               Harnesses.classify_compute_health(snap(:missing, []), @now)
    end

    test "unknown state surfaces as :error rather than asserting health" do
      assert {:error, {:unknown_state, :weird}} =
               Harnesses.classify_compute_health(snap(:weird, []), @now)
    end
  end

  describe "diagnose_compute_health/1" do
    test ":ok renders a healthy line" do
      assert Harnesses.diagnose_compute_health({:ok, %{}}) =~ "healthy"
    end

    test "OOM diagnosis names memory specifically" do
      result =
        Harnesses.diagnose_compute_health(
          {:crash_looping, %{oom_killed: true, exit_code: 137, cap_reached: false}}
        )

      assert result =~ "memory"
    end

    test "exit_code=1 diagnosis names the entrypoint" do
      result =
        Harnesses.diagnose_compute_health(
          {:crash_looping, %{oom_killed: false, exit_code: 1, cap_reached: false}}
        )

      assert result =~ "entrypoint"
    end

    test "cap-reached diagnosis names manual reprovision" do
      result =
        Harnesses.diagnose_compute_health(
          {:crash_looping, %{oom_killed: false, exit_code: nil, cap_reached: true}}
        )

      assert result =~ "reprovision"
    end

    test ":missing reasons render distinct copy" do
      assert Harnesses.diagnose_compute_health({:missing, %{reason: :no_machine_row}}) =~
               "never been provisioned"

      assert Harnesses.diagnose_compute_health({:missing, %{reason: :no_external_id}}) =~
               "still in flight"
    end

    test ":error diagnosis is transient-friendly" do
      assert Harnesses.diagnose_compute_health({:error, :timeout}) =~ "Couldn't read"
    end
  end
end
