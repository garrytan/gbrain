defmodule GBrain.MemoriesTest do
  use GBrain.DataCase, async: true

  alias GBrain.Memories
  import GBrain.TestHelpers

  describe "create/2" do
    test "creates a memory in an org" do
      org = org_fixture()
      assert {:ok, memory} = Memories.create(org, %{"name" => "Civic Notebook"})
      assert memory.org_id == org.id
      assert memory.name == "Civic Notebook"
      assert memory.runtime == :gbrain
    end

    test "rejects missing name" do
      org = org_fixture()
      assert {:error, %Ecto.Changeset{}} = Memories.create(org, %{"name" => ""})
    end

    test "allows duplicate names within the same org (no slug)" do
      org = org_fixture()
      assert {:ok, _} = Memories.create(org, %{"name" => "Same"})
      assert {:ok, _} = Memories.create(org, %{"name" => "Same"})
    end

    test "rejects unknown runtime" do
      org = org_fixture()

      assert {:error, %Ecto.Changeset{}} =
               Memories.create(org, %{"name" => "x", "runtime" => "hermes"})
    end
  end

  describe "list_for_org/1" do
    test "returns memories alphabetical by name" do
      org = org_fixture()
      _b = memory_fixture(org, name: "Beta")
      _a = memory_fixture(org, name: "Alpha")

      assert ["Alpha", "Beta"] == Memories.list_for_org(org) |> Enum.map(& &1.name)
    end

    test "scopes to the requested org only" do
      org_a = org_fixture()
      org_b = org_fixture()
      _ = memory_fixture(org_a, name: "A's")
      _ = memory_fixture(org_b, name: "B's")

      assert ["A's"] == Memories.list_for_org(org_a) |> Enum.map(& &1.name)
    end
  end

  describe "entitlements" do
    test "record_entitlement creates the row first time, updates on subsequent calls" do
      memory = memory_fixture(org_fixture())

      assert {:ok, ent1} = Memories.record_entitlement(memory, "sub_one")
      assert ent1.stripe_subscription_id == "sub_one"

      assert {:ok, ent2} = Memories.record_entitlement(memory, "sub_two")
      assert ent2.id == ent1.id
      assert ent2.stripe_subscription_id == "sub_two"
    end

    test "get_memory_by_subscription resolves through the entitlement" do
      org = org_fixture()
      memory = memory_fixture(org)
      {:ok, _} = Memories.record_entitlement(memory, "sub_xyz")

      assert %{id: id} = Memories.get_memory_by_subscription("sub_xyz")
      assert id == memory.id
    end
  end

  describe "with_runtime/1" do
    test "preloads entitlement and machine + fly_detail" do
      memory = memory_fixture(org_fixture())
      {:ok, _ent} = Memories.record_entitlement(memory, "sub_1")

      preloaded = Memories.with_runtime(memory)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.entitlement)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.machine)
    end
  end

  describe "adapter_name/1" do
    test "prefixes with gbrain-m so the namespace doesn't collide with harnesses" do
      memory = memory_fixture(org_fixture())
      assert Memories.adapter_name(memory) == "gbrain-m#{memory.id}"
    end
  end
end
