defmodule GBrain.BrainsTest do
  use GBrain.DataCase, async: true

  alias GBrain.Brains
  import GBrain.TestHelpers

  describe "create/2" do
    test "creates a brain in an org" do
      org = org_fixture()
      assert {:ok, brain} = Brains.create(org, %{"name" => "Watch SF"})
      assert brain.org_id == org.id
      assert brain.name == "Watch SF"
    end

    test "rejects missing name" do
      org = org_fixture()
      assert {:error, %Ecto.Changeset{}} = Brains.create(org, %{"name" => ""})
    end

    test "allows duplicate names within the same org (no slug means no uniqueness)" do
      org = org_fixture()
      assert {:ok, _} = Brains.create(org, %{"name" => "Same"})
      assert {:ok, _} = Brains.create(org, %{"name" => "Same"})
    end
  end

  describe "entitlements" do
    test "record_entitlement creates the row first time, updates on subsequent calls" do
      brain = brain_fixture(org_fixture())

      assert {:ok, ent1} = Brains.record_entitlement(brain, "sub_one")
      assert ent1.stripe_subscription_id == "sub_one"

      assert {:ok, ent2} = Brains.record_entitlement(brain, "sub_two")
      assert ent2.id == ent1.id
      assert ent2.stripe_subscription_id == "sub_two"
    end

    test "get_brain_by_subscription resolves through the entitlement" do
      org = org_fixture()
      brain = brain_fixture(org)
      {:ok, _} = Brains.record_entitlement(brain, "sub_xyz")

      assert %{id: id} = Brains.get_brain_by_subscription("sub_xyz")
      assert id == brain.id
    end
  end

  describe "list_for_org/1" do
    test "returns brains alphabetical by name" do
      org = org_fixture()
      _b = brain_fixture(org, name: "Beta")
      _a = brain_fixture(org, name: "Alpha")

      assert ["Alpha", "Beta"] == Brains.list_for_org(org) |> Enum.map(& &1.name)
    end
  end

  describe "with_runtime/1" do
    test "preloads entitlement and machine + fly_detail" do
      brain = brain_fixture(org_fixture())
      {:ok, _ent} = Brains.record_entitlement(brain, "sub_1")

      preloaded = Brains.with_runtime(brain)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.entitlement)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.machine)
    end
  end

  describe "PubSub events" do
    test "subscribe + log delivers a :brain_event message to the subscriber" do
      brain = brain_fixture(org_fixture())
      :ok = Brains.subscribe(brain)

      :ok = Brains.log(brain, "hello")

      assert_receive {:brain_event, :log, "hello"}, 500
    end

    test "broadcast_status delivers a :status event" do
      brain = brain_fixture(org_fixture())
      :ok = Brains.subscribe(brain)

      :ok = Brains.broadcast_status(brain, :running)

      assert_receive {:brain_event, :status, :running}, 500
    end

    test "events are scoped to the brain — other brains' events don't leak" do
      brain1 = brain_fixture(org_fixture())
      brain2 = brain_fixture(org_fixture())

      :ok = Brains.subscribe(brain1)
      :ok = Brains.log(brain2, "for the other brain")

      refute_receive {:brain_event, :log, _}, 100
    end

    test "topic/1 accepts both a brain struct and an integer id" do
      brain = brain_fixture(org_fixture())
      assert Brains.topic(brain) == Brains.topic(brain.id)
      assert Brains.topic(brain) =~ ~r/^brain:\d+$/
    end
  end

  describe "reset/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "destroys the machine and re-enqueues provisioning", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)
        assert Brains.current_machine(brain) != nil

        assert {:ok, %Oban.Job{}} = Brains.reset(brain)
        assert Brains.current_machine(brain) == nil
      end)
    end

    test "succeeds even when there's no current machine to destroy", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:ok, %Oban.Job{}} = Brains.reset(brain)
      end)
    end
  end

  describe "delete/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "deletes the brain row and tears down the machine", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)

        assert :ok = Brains.delete(brain)
        assert Brains.get(brain.id) == nil
      end)
    end

    test "deletes a brain that never had a machine", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Brains.delete(brain)
        assert Brains.get(brain.id) == nil
      end)
    end
  end

  describe "destroy_machine/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "is a no-op when the brain has no machine", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Brains.destroy_machine(brain)
      end)
    end

    test "tears down the machine + volume and removes the row", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)
        assert Brains.current_machine(brain) != nil

        assert :ok = Brains.destroy_machine(brain)
        assert Brains.current_machine(brain) == nil

        calls = GBrain.Infra.Adapters.Stub.calls(agent)
        assert Enum.any?(calls, &match?({:destroy_machine, _}, &1))
        assert Enum.any?(calls, &match?({:destroy_volume, _}, &1))
      end)
    end
  end

  describe "recreate_machine/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "destroys + recreates the container WITHOUT touching the volume", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
        calls_before = length(GBrain.Infra.Adapters.Stub.calls(agent))

        assert {:ok, _machine} = Brains.recreate_machine(brain)

        new_calls =
          GBrain.Infra.Adapters.Stub.calls(agent)
          |> Enum.drop(calls_before)

        assert Enum.any?(new_calls, &match?({:destroy_machine, _}, &1))
        assert Enum.any?(new_calls, &match?({:create_machine, _, _}, &1))

        # The whole point of recreate_machine: the volume holds the brain's
        # memory (openclaw session JSONL, agent state). If we touch it we
        # silently amnesia the brain on every image upgrade.
        refute Enum.any?(new_calls, &match?({:destroy_volume, _}, &1))
        refute Enum.any?(new_calls, &match?({:create_volume, _, _}, &1))
      end)
    end

    test "leaves the brain in :running state with last_healthy_at refreshed", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
        before = Brains.current_machine(brain)

        assert {:ok, machine} = Brains.recreate_machine(brain)
        assert machine.status == :running
        assert DateTime.compare(machine.last_healthy_at, before.last_healthy_at) in [:gt, :eq]
      end)
    end

    test "returns {:error, :no_machine} when brain has never been provisioned", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:error, :no_machine} = Brains.recreate_machine(brain)
      end)
    end
  end

  describe "labels passed to the adapter" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "provision/1 tags the volume + machine with app=gbrain and gbrain.brain_id",
         %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)
      end)

      calls = GBrain.Infra.Adapters.Stub.calls(agent)

      assert {:create_volume, _name, vol_opts} =
               Enum.find(calls, &match?({:create_volume, _, _}, &1))

      assert {:create_machine, _name, mach_opts} =
               Enum.find(calls, &match?({:create_machine, _, _}, &1))

      vol_labels = Keyword.get(vol_opts, :labels, [])
      mach_labels = Keyword.get(mach_opts, :labels, [])

      assert {"app", "gbrain"} in vol_labels
      assert {"gbrain.brain_id", Integer.to_string(brain.id)} in vol_labels

      assert {"app", "gbrain"} in mach_labels
      assert {"gbrain.brain_id", Integer.to_string(brain.id)} in mach_labels
    end
  end
end
