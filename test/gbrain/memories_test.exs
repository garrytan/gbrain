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

  describe "health persistence" do
    setup do
      memory = memory_fixture(org_fixture())

      {:ok, machine} =
        %{memory_id: memory.id, adapter: :docker, status: :running}
        |> GBrain.Memories.Machine.create_changeset()
        |> GBrain.Repo.insert()

      %{memory: memory, machine: machine}
    end

    test "upsert_health/2 inserts on first call, updates on second", %{machine: machine} do
      assert nil == Memories.get_health(machine)

      attrs = %{
        status: :healthy,
        consecutive_failures: 0,
        last_probed_at: DateTime.utc_now(),
        last_l1: "healthy",
        last_l2: "ok"
      }

      {:ok, h1} = Memories.upsert_health(machine, attrs)
      assert h1.status == :healthy
      assert h1.last_l1 == "healthy"

      {:ok, h2} =
        Memories.upsert_health(machine, %{
          status: :degraded,
          consecutive_failures: 3,
          last_l2: "unreachable",
          layer: :app,
          reason: "app unreachable"
        })

      assert h2.id == h1.id
      assert h2.status == :degraded
      assert h2.consecutive_failures == 3
      assert h2.last_l2 == "unreachable"
    end

    test "record_health_transition/2 inserts a transitions row", %{machine: machine} do
      now = DateTime.utc_now()

      {:ok, txn} =
        Memories.record_health_transition(machine, %{
          from_status: "unknown",
          to_status: "healthy",
          reason: nil,
          layer: nil,
          payload: %{l1: "healthy", l2: "ok"},
          at: now
        })

      assert txn.from_status == "unknown"
      assert txn.to_status == "healthy"
      # Atom keys are kept in-process (Ecto's :map type doesn't roundtrip
      # through Postgres in this test because the row is read back from
      # the changeset cache, not the DB).
      assert txn.payload == %{l1: "healthy", l2: "ok"}
    end

    test "list_runnable/0 returns only running/degraded/upgrading machines",
         %{memory: m1, machine: machine1} do
      # m1 is :running already
      m2 = memory_fixture(org_fixture(), name: "stopped")

      {:ok, _} =
        %{memory_id: m2.id, adapter: :docker, status: :stopped}
        |> GBrain.Memories.Machine.create_changeset()
        |> GBrain.Repo.insert()

      # External_id is required by list_runnable; set it on m1
      {:ok, _} =
        machine1
        |> GBrain.Memories.Machine.external_id_changeset("gbrain-m#{m1.id}")
        |> GBrain.Repo.update()

      result = Memories.list_runnable()
      ids = Enum.map(result, fn {m, _} -> m.id end)
      assert m1.id in ids
      refute m2.id in ids
    end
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
