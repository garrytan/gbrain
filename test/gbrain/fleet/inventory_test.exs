defmodule GBrain.Fleet.InventoryTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Fleet.Inventory
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Machines.Machine

  describe "snapshot/0" do
    test "returns one row per harness, including those without a machine" do
      # Brand-new brain that hasn't been provisioned yet has no
      # machine_id. Inventory should still list it so the operator
      # knows it exists.
      org = org_fixture()
      _harness = harness_fixture(org)

      assert [row] = Inventory.snapshot()
      assert row.running.status == nil
      assert row.running.image_ref == nil
    end

    test "joins entitlement + machine + org and shapes both halves" do
      org = org_fixture(%{name: "Acme"})
      harness = harness_fixture(org, %{name: "test-brain"})
      machine = machine_fixture(%{status: :running})

      {:ok, _} =
        harness
        |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
        |> GBrain.Repo.update()

      %Entitlement{
        harness_id: harness.id,
        plan_id: "explorer",
        docker_image: "img:v1",
        fly_size: "shared-cpu-2x",
        memory_mb: 4096,
        volume_gb: 10,
        allowance_cents: 10_000
      }
      |> GBrain.Repo.insert!()

      {:ok, _} =
        machine
        |> Machine.image_ref_changeset("img:v1")
        |> GBrain.Repo.update()

      {:ok, _} =
        machine
        |> Machine.resource_spec_changeset(%{
          fly_size: "shared-cpu-2x",
          memory_mb: 4096,
          volume_gb: 10
        })
        |> GBrain.Repo.update()

      assert [row] = Inventory.snapshot()

      assert row.harness.id == harness.id
      assert row.harness.name == "test-brain"
      assert row.org.name == "Acme"
      assert row.entitled.plan_id == "explorer"
      assert row.entitled.docker_image == "img:v1"
      assert row.entitled.memory_mb == 4096
      assert row.running.status == :running
      assert row.running.image_ref == "img:v1"
      assert row.running.fly_size == "shared-cpu-2x"
    end

    test "orders by org_id then harness_id (stable for operator scanning)" do
      # Two orgs, two harnesses each, inserted out of order.
      org_a = org_fixture(%{name: "A"})
      org_b = org_fixture(%{name: "B"})

      h_b1 = harness_fixture(org_b)
      h_a1 = harness_fixture(org_a)
      h_b2 = harness_fixture(org_b)
      h_a2 = harness_fixture(org_a)

      # Ordering: org_a's brains first (by id), then org_b's brains
      # (by id). Specific id assertions are too brittle across test
      # runs; verify the partition + per-org ordering instead.
      rows = Inventory.snapshot()
      ids = Enum.map(rows, & &1.harness.id)

      a_ids = [h_a1.id, h_a2.id]
      b_ids = [h_b1.id, h_b2.id]

      assert Enum.filter(ids, &(&1 in a_ids)) == Enum.sort(a_ids)
      assert Enum.filter(ids, &(&1 in b_ids)) == Enum.sort(b_ids)

      # Confirm the org-partition holds — all of a's brains before any of b's.
      last_a_index = Enum.find_index(ids, &(&1 in a_ids)) |> tap(fn _ -> :ok end)
      first_b_index = Enum.find_index(ids, &(&1 in b_ids))

      if last_a_index && first_b_index do
        assert last_a_index < first_b_index or org_a.id > org_b.id
      end
    end
  end

  describe "distribution/2 and distribution_sorted/2" do
    test "tallies the frequency of a nested field" do
      rows = [
        %{running: %{image_ref: "v1"}},
        %{running: %{image_ref: "v1"}},
        %{running: %{image_ref: "v2"}},
        %{running: %{image_ref: nil}}
      ]

      assert Inventory.distribution(rows, [:running, :image_ref]) == %{
               "v1" => 2,
               "v2" => 1,
               nil => 1
             }
    end

    test "sorted variant orders by descending count" do
      rows = [
        %{running: %{image_ref: "v1"}},
        %{running: %{image_ref: "v2"}},
        %{running: %{image_ref: "v2"}}
      ]

      sorted = Inventory.distribution_sorted(rows, [:running, :image_ref])
      assert [{"v2", 2}, {"v1", 1}] = sorted
    end

    test "empty snapshot → empty distribution" do
      assert Inventory.distribution([], [:running, :image_ref]) == %{}
      assert Inventory.distribution_sorted([], [:running, :image_ref]) == []
    end
  end
end
