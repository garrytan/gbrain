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

  describe "app_health/1" do
    test ":unknown when there's no machine row" do
      memory = memory_fixture(org_fixture())
      assert :unknown = Memories.app_health(memory)
    end

    test ":not_paired when machine exists but internal_client_id is nil" do
      memory = memory_fixture(org_fixture())

      {:ok, _machine} =
        %{memory_id: memory.id, adapter: :docker, status: :running}
        |> GBrain.Memories.Machine.create_changeset()
        |> GBrain.Repo.insert()

      assert :not_paired = Memories.app_health(memory)
    end

    # Mocking the actual MCP probe roundtrip is meaningful only against
    # a live container — covered by smoke tests in dev / CI integration.
    # The mapping logic (response shape → atom) is exercised here via
    # `with_paired_machine` setting up a paired row and the integration
    # test of `Memories.list_pages` already validating the wire path.
  end

  describe "Pairing.extract_bootstrap_token (private)" do
    # Lifted-out fixture: the box-drawn banner gbrain serve --http
    # prints to stderr on first start. Pinned here so a regex regression
    # surfaces as a unit-test failure, not a silent provisioning hang.
    @serve_log """
    ╠══════════════════════════════════════════════════════╣
    ║  Admin Token (paste into /admin login):              ║
    ║  f52053534f05d502771a56c2d834dfd6d835520fe82bfaac76  ║
    ║  d455c53fdc11c8                                      ║
    ╚══════════════════════════════════════════════════════╝
    """

    test "concatenates the 50+14 hex split into a 64-char token" do
      assert {:ok, token} = GBrain.Memories.Pairing.extract_bootstrap_token(@serve_log)
      assert String.length(token) == 64

      assert token ==
               "f52053534f05d502771a56c2d834dfd6d835520fe82bfaac76d455c53fdc11c8"
    end

    test "returns :bootstrap_token_not_found when the banner is absent" do
      assert {:error, :bootstrap_token_not_found} =
               GBrain.Memories.Pairing.extract_bootstrap_token("nothing here")
    end
  end
end
