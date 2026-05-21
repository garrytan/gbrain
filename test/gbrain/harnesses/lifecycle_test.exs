defmodule GBrain.Harnesses.LifecycleTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses.{Harness, Lifecycle}
  alias GBrain.Machines.Machine
  alias GBrain.Machines.Transition, as: MachineTransition
  alias GBrain.Repo
  import GBrain.TestHelpers

  defp setup_harness_with_machine(status) do
    harness = harness_fixture(org_fixture())

    {:ok, machine} =
      %{adapter: :docker, status: status}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    harness
  end

  describe "mark_provisioning/2" do
    test "transitions pending → provisioning, returns updated machine" do
      harness = setup_harness_with_machine(:pending)
      assert {:ok, %Machine{status: :provisioning}} = Lifecycle.mark_provisioning(harness)
    end

    test "writes a transition row with from/to/source/reason" do
      harness = setup_harness_with_machine(:pending)
      {:ok, _} = Lifecycle.mark_provisioning(harness, reason: "test reason")

      [row | _] = Repo.all(MachineTransition)
      assert row.from_status == "pending"
      assert row.to_status == "provisioning"
      assert row.source == "provision_worker"
      assert row.reason == "test reason"
      assert %DateTime{} = row.occurred_at
    end

    test "rejects an illegal transition (no machine row)" do
      harness = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Lifecycle.mark_provisioning(harness)
    end

    test "rejects an illegal transition graph and writes no log row" do
      # destroyed → provisioning is not allowed
      harness = setup_harness_with_machine(:destroyed)

      assert {:error, %Ecto.Changeset{}} = Lifecycle.mark_provisioning(harness)
      assert Repo.aggregate(MachineTransition, :count) == 0
    end
  end

  describe "mark_running/2" do
    test "stamps last_healthy_at automatically" do
      harness = setup_harness_with_machine(:provisioning)
      assert {:ok, machine} = Lifecycle.mark_running(harness)
      assert %DateTime{} = machine.last_healthy_at
    end
  end

  describe "mark_degraded/2" do
    test "transitions running → degraded with the agent_channel source" do
      harness = setup_harness_with_machine(:running)

      {:ok, _} =
        Lifecycle.mark_degraded(harness,
          source: :agent_channel,
          reason: "gateway_ok=false"
        )

      [row] = Repo.all(MachineTransition)
      assert row.from_status == "running"
      assert row.to_status == "degraded"
      assert row.source == "agent_channel"
    end
  end

  describe "mark_destroying/2" do
    test "transitions running → destroying" do
      harness = setup_harness_with_machine(:running)
      assert {:ok, %Machine{status: :destroying}} = Lifecycle.mark_destroying(harness)
    end

    test "transitions provisioning → destroying (user destroys mid-provision)" do
      harness = setup_harness_with_machine(:provisioning)
      assert {:ok, %Machine{status: :destroying}} = Lifecycle.mark_destroying(harness)
    end

    test "writes a transition row with the brains source" do
      harness = setup_harness_with_machine(:running)
      {:ok, _} = Lifecycle.mark_destroying(harness, reason: "destroy confirmed")

      [row | _] = Repo.all(MachineTransition)
      assert row.from_status == "running"
      assert row.to_status == "destroying"
      assert row.source == "brains"
      assert row.reason == "destroy confirmed"
    end

    test "from :destroying only :destroyed is reachable" do
      harness = setup_harness_with_machine(:destroying)
      assert {:error, %Ecto.Changeset{}} = Lifecycle.mark_running(harness)
      assert {:ok, %Machine{status: :destroyed}} = Lifecycle.mark_destroyed(harness)
    end

    test "mark_stopped/2 transitions :running → :stopped (operator halt)" do
      harness = setup_harness_with_machine(:running)
      assert {:ok, %Machine{status: :stopped}} = Lifecycle.mark_stopped(harness, reason: "halt")
    end

    test "mark_upgrading/2 transitions :running → :upgrading" do
      harness = setup_harness_with_machine(:running)

      assert {:ok, %Machine{status: :upgrading}} =
               Lifecycle.mark_upgrading(harness, reason: "image bump")
    end
  end

  describe "timeline/2" do
    test "returns transitions newest-first, capped at limit" do
      harness = setup_harness_with_machine(:pending)
      {:ok, _} = Lifecycle.mark_provisioning(harness, reason: "step 1")
      {:ok, _} = Lifecycle.mark_running(harness, reason: "step 2")
      {:ok, _} = Lifecycle.mark_degraded(harness, reason: "step 3")

      timeline = Lifecycle.timeline(harness)

      assert [%{to_status: "degraded"}, %{to_status: "running"}, %{to_status: "provisioning"}] =
               timeline

      assert Lifecycle.timeline(harness, limit: 1) |> length() == 1
    end

    test "returns [] for a brain with no machine" do
      harness = harness_fixture(org_fixture())
      assert Lifecycle.timeline(harness) == []
    end
  end
end
