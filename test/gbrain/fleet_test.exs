defmodule GBrain.FleetTest do
  @moduledoc """
  Fleet drift report — aggregates every harness with a runtime into a
  row that ministry/fleet UI consumes. Read-only (DB query + plan
  catalog); no adapter round-trip.
  """

  use GBrain.DataCase, async: false

  alias GBrain.Fleet
  alias GBrain.Machines

  import GBrain.TestHelpers

  describe "fleet_drift_status/0" do
    test "empty fleet → empty list" do
      assert Fleet.fleet_drift_status() == []
    end

    test "harness without a machine → :unknown drift, machine_id nil" do
      org = org_fixture()
      _h = harness_fixture(org, name: "Watch SF")

      assert [row] = Fleet.fleet_drift_status()
      assert row.kind == :harness
      assert row.owner_name == "Watch SF"
      assert row.machine_id == nil
      assert row.drift == :unknown
      assert row.running == nil
      # The expected image is the resolved Explorer plan's docker.image.
      assert row.expected == GBrain.Plans.get("explorer").docker.image
    end

    test "harness with a machine + image_ref → :aligned when matches plan, :drifted otherwise" do
      org = org_fixture()
      h = harness_fixture(org, name: "Aligned")
      expected = GBrain.Plans.get("explorer").docker.image

      {h, machine} = with_machine(h, %{status: :running, external_id: "mach-a"})
      {:ok, _} = Machines.store_image_ref(machine, expected)

      [row | _] = Fleet.fleet_drift_status() |> Enum.filter(&(&1.owner_id == h.id))
      assert row.drift == :aligned

      # Now stamp a different image_ref to land in :drifted.
      h2 = harness_fixture(org, name: "Drifted")
      {h2, m2} = with_machine(h2, %{status: :running, external_id: "mach-b"})
      {:ok, _} = Machines.store_image_ref(m2, "different-image:abc")

      [row2 | _] = Fleet.fleet_drift_status() |> Enum.filter(&(&1.owner_id == h2.id))
      assert row2.drift == :drifted
      assert row2.running == "different-image:abc"
      assert row2.expected == expected
    end

    test "harness with a machine but no image_ref → :unknown" do
      org = org_fixture()
      h = harness_fixture(org, name: "Unknown image")
      {_h, _m} = with_machine(h, %{status: :running, external_id: "mach-c"})

      [row | _] = Fleet.fleet_drift_status() |> Enum.filter(&(&1.owner_id == h.id))
      assert row.drift == :unknown
      assert row.running == nil
    end
  end
end
