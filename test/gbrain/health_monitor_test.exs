defmodule GBrain.HealthMonitorTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.{HealthMonitor, Machines}
  alias GBrain.Machines.Machine

  describe "maybe_recover_lifecycle/4" do
    # Behavior contract: this is what used to happen on Phoenix.Presence
    # agent-channel rejoin (`maybe_recover_from_degraded/1`). Lost when
    # we removed the channel; restored here with the monitor's tick as
    # the trigger. A stuck `:degraded` lifecycle that's now reachable
    # must self-heal — otherwise users see a wrong "Degraded" pill on
    # a brain whose gateway is fine.

    test "flips :degraded → :running when derived health is :healthy" do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :degraded})

      assert :ok =
               HealthMonitor.maybe_recover_lifecycle(
                 :harness,
                 harness,
                 machine,
                 %{status: :healthy}
               )

      assert %Machine{status: :running} = Machines.current_machine_for(harness)
    end

    test "no-op when lifecycle is already :running" do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :running})

      assert :ok =
               HealthMonitor.maybe_recover_lifecycle(
                 :harness,
                 harness,
                 machine,
                 %{status: :healthy}
               )

      assert %Machine{status: :running} = Machines.current_machine_for(harness)
    end

    test "no-op when derived health is :degraded (still bad)" do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :degraded})

      assert :ok =
               HealthMonitor.maybe_recover_lifecycle(
                 :harness,
                 harness,
                 machine,
                 %{status: :degraded}
               )

      assert %Machine{status: :degraded} = Machines.current_machine_for(harness)
    end

    test "no-op for :memory kind (Memories has no Lifecycle module yet)" do
      memory = memory_fixture(org_fixture())
      {memory, machine} = with_machine(memory, %{status: :degraded})

      assert :ok =
               HealthMonitor.maybe_recover_lifecycle(
                 :memory,
                 memory,
                 machine,
                 %{status: :healthy}
               )

      assert %Machine{status: :degraded} = Machines.current_machine_for(memory)
    end
  end

  describe "interval_seconds_for/1 — per-status probe cadence" do
    test "unreachable + starting + degraded probe at sub-30s intervals" do
      assert HealthMonitor.interval_seconds_for(:unreachable) == 5
      assert HealthMonitor.interval_seconds_for(:starting) == 10
      assert HealthMonitor.interval_seconds_for(:degraded) == 10
    end

    test "healthy + unknown probe at 30s" do
      assert HealthMonitor.interval_seconds_for(:healthy) == 30
      assert HealthMonitor.interval_seconds_for(:unknown) == 30
    end

    test "unknown atom falls back to default" do
      assert HealthMonitor.interval_seconds_for(:something_new) == 30
    end

    test "binary status works (e.g. when called with a stringified field)" do
      assert HealthMonitor.interval_seconds_for("unreachable") == 5
      assert HealthMonitor.interval_seconds_for("does-not-exist") == 30
    end
  end

  describe "due?/2 — probe scheduling predicate" do
    test "no health row at all → due (newly-provisioned machine)" do
      assert HealthMonitor.due?(nil, DateTime.utc_now())
    end

    test "health row without last_probed_at → due" do
      assert HealthMonitor.due?(%{status: :healthy, last_probed_at: nil}, DateTime.utc_now())
    end

    test "healthy and just probed → NOT due (saves 5 ticks of work)" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :healthy, last_probed_at: ~U[2026-05-12 21:59:55Z]}
      refute HealthMonitor.due?(health, now)
    end

    test "healthy and 30s+ since last probe → due" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :healthy, last_probed_at: ~U[2026-05-12 21:59:29Z]}
      assert HealthMonitor.due?(health, now)
    end

    test "unreachable and just probed (<5s ago) → NOT due" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :unreachable, last_probed_at: ~U[2026-05-12 21:59:58Z]}
      refute HealthMonitor.due?(health, now)
    end

    test "unreachable and 5s+ since last probe → due (recovery hits hard)" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :unreachable, last_probed_at: ~U[2026-05-12 21:59:55Z]}
      assert HealthMonitor.due?(health, now)
    end

    test "degraded probes at 10s, not 30s — half as long under repair" do
      now = ~U[2026-05-12 22:00:00Z]
      not_yet = %{status: :degraded, last_probed_at: ~U[2026-05-12 21:59:55Z]}
      refute HealthMonitor.due?(not_yet, now)

      due = %{status: :degraded, last_probed_at: ~U[2026-05-12 21:59:48Z]}
      assert HealthMonitor.due?(due, now)
    end
  end
end
