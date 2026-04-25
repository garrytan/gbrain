defmodule GStack.BrainsTest do
  use GStack.DataCase, async: true

  alias GStack.Brains
  import GStack.TestHelpers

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

  describe "destroy_machine/1" do
    setup do
      {:ok, agent} = GStack.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "is a no-op when the brain has no machine", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GStack.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Brains.destroy_machine(brain)
      end)
    end

    test "tears down the machine + volume and removes the row", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GStack.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)
        assert Brains.current_machine(brain) != nil

        assert :ok = Brains.destroy_machine(brain)
        assert Brains.current_machine(brain) == nil

        calls = GStack.Infra.Adapters.Stub.calls(agent)
        assert Enum.any?(calls, &match?({:destroy_machine, _}, &1))
        assert Enum.any?(calls, &match?({:destroy_volume, _}, &1))
      end)
    end
  end
end
