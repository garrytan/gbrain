defmodule GBrain.Harnesses.LifecycleTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses.{Lifecycle, Machine, MachineTransition}
  alias GBrain.Repo
  import GBrain.TestHelpers

  defp setup_brain_with_machine(status) do
    brain = brain_fixture(org_fixture())

    {:ok, _} =
      %{harness_id: brain.id, adapter: :docker, status: status}
      |> Machine.create_changeset()
      |> Repo.insert()

    brain
  end

  describe "mark_provisioning/2" do
    test "transitions pending → provisioning, returns updated machine" do
      brain = setup_brain_with_machine(:pending)
      assert {:ok, %Machine{status: :provisioning}} = Lifecycle.mark_provisioning(brain)
    end

    test "writes a transition row with from/to/source/reason" do
      brain = setup_brain_with_machine(:pending)
      {:ok, _} = Lifecycle.mark_provisioning(brain, reason: "test reason")

      [row | _] = Repo.all(MachineTransition)
      assert row.from_status == "pending"
      assert row.to_status == "provisioning"
      assert row.source == "provision_worker"
      assert row.reason == "test reason"
      assert %DateTime{} = row.occurred_at
    end

    test "rejects an illegal transition (no machine row)" do
      brain = brain_fixture(org_fixture())
      assert {:error, :no_machine} = Lifecycle.mark_provisioning(brain)
    end

    test "rejects an illegal transition graph and writes no log row" do
      # destroyed → provisioning is not allowed
      brain = setup_brain_with_machine(:destroyed)

      assert {:error, %Ecto.Changeset{}} = Lifecycle.mark_provisioning(brain)
      assert Repo.aggregate(MachineTransition, :count) == 0
    end
  end

  describe "mark_running/2" do
    test "stamps last_healthy_at automatically" do
      brain = setup_brain_with_machine(:provisioning)
      assert {:ok, machine} = Lifecycle.mark_running(brain)
      assert %DateTime{} = machine.last_healthy_at
    end
  end

  describe "mark_degraded/2" do
    test "transitions running → degraded with the agent_channel source" do
      brain = setup_brain_with_machine(:running)

      {:ok, _} =
        Lifecycle.mark_degraded(brain,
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
      brain = setup_brain_with_machine(:running)
      assert {:ok, %Machine{status: :destroying}} = Lifecycle.mark_destroying(brain)
    end

    test "transitions provisioning → destroying (user destroys mid-provision)" do
      brain = setup_brain_with_machine(:provisioning)
      assert {:ok, %Machine{status: :destroying}} = Lifecycle.mark_destroying(brain)
    end

    test "writes a transition row with the brains source" do
      brain = setup_brain_with_machine(:running)
      {:ok, _} = Lifecycle.mark_destroying(brain, reason: "destroy confirmed")

      [row | _] = Repo.all(MachineTransition)
      assert row.from_status == "running"
      assert row.to_status == "destroying"
      assert row.source == "brains"
      assert row.reason == "destroy confirmed"
    end

    test "from :destroying only :destroyed is reachable" do
      brain = setup_brain_with_machine(:destroying)
      assert {:error, %Ecto.Changeset{}} = Lifecycle.mark_running(brain)
      assert {:ok, %Machine{status: :destroyed}} = Lifecycle.mark_destroyed(brain)
    end
  end

  describe "timeline/2" do
    test "returns transitions newest-first, capped at limit" do
      brain = setup_brain_with_machine(:pending)
      {:ok, _} = Lifecycle.mark_provisioning(brain, reason: "step 1")
      {:ok, _} = Lifecycle.mark_running(brain, reason: "step 2")
      {:ok, _} = Lifecycle.mark_degraded(brain, reason: "step 3")

      timeline = Lifecycle.timeline(brain)

      assert [%{to_status: "degraded"}, %{to_status: "running"}, %{to_status: "provisioning"}] =
               timeline

      assert Lifecycle.timeline(brain, limit: 1) |> length() == 1
    end

    test "returns [] for a brain with no machine" do
      brain = brain_fixture(org_fixture())
      assert Lifecycle.timeline(brain) == []
    end
  end
end
