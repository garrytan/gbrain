defmodule GStack.BrainsTest do
  use GStack.DataCase, async: true

  alias GStack.Brains
  import GStack.TestHelpers

  describe "create/2" do
    test "creates a brain in an org" do
      org = org_fixture()
      assert {:ok, brain} = Brains.create(org, %{"name" => "Watch SF", "slug" => "watch-sf"})
      assert brain.org_id == org.id
      assert brain.slug == "watch-sf"
    end

    test "rejects duplicate slug within the same org" do
      org = org_fixture()
      assert {:ok, _} = Brains.create(org, %{"name" => "A", "slug" => "dup"})
      assert {:error, %Ecto.Changeset{}} = Brains.create(org, %{"name" => "B", "slug" => "dup"})
    end

    test "allows the same slug across different orgs" do
      org1 = org_fixture()
      org2 = org_fixture()
      assert {:ok, _} = Brains.create(org1, %{"name" => "A", "slug" => "watch"})
      assert {:ok, _} = Brains.create(org2, %{"name" => "A", "slug" => "watch"})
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
      _b = brain_fixture(org, name: "Beta", slug: "beta")
      _a = brain_fixture(org, name: "Alpha", slug: "alpha")

      assert ["Alpha", "Beta"] == Brains.list_for_org(org) |> Enum.map(& &1.name)
    end
  end
end
