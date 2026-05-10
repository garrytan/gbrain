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
end
