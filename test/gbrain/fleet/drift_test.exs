defmodule GBrain.Fleet.DriftTest do
  @moduledoc """
  Drift detection covers two surfaces:

    * `compare/2` + `describe/2` — pure string comparison used at
      fleet-upgrade time. Tested in the first describe blocks.
    * `scan_runtime_config/0` — DB-backed scan over every harness's
      entitlement-vs-machine runtime fields. Tested in the last
      describe block; requires DataCase for transactional Repo access.
  """
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Fleet.Drift

  describe "compare/2" do
    test "exact match → aligned" do
      ref = "registry.fly.io/gbrain-runtime-openclaw:f91a320"
      assert Drift.compare(ref, ref) == :aligned
    end

    test "different tags on the same repo → drifted" do
      assert Drift.compare(
               "registry.fly.io/gbrain-runtime-openclaw:f91a320",
               "registry.fly.io/gbrain-runtime-openclaw:abc1234"
             ) == :drifted
    end

    test "tag vs digest on the same repo → drifted (false positive accepted for v1)" do
      # We don't resolve tags to digests at this layer; an operator
      # looking at the admin row decides whether to act. Phase 4
      # reconciliation does a registry lookup when it matters.
      assert Drift.compare(
               "registry.fly.io/gbrain-runtime-openclaw@sha256:abcd",
               "registry.fly.io/gbrain-runtime-openclaw:f91a320"
             ) == :drifted
    end

    test "identical digest-pinned strings → aligned" do
      # The shape `image_ref` carries after #258: requested URL +
      # resolved digest. Same digest on both sides = no drift.
      ref = "registry.fly.io/gbrain-runtime-openclaw:latest@sha256:abc123def456"
      assert Drift.compare(ref, ref) == :aligned
    end

    test "same image url, different resolved digests → drifted" do
      # The case the issue exists to make detectable. Two brains
      # both asking for `:latest` but landing on different content.
      # Pre-#258 this would have compared `:latest == :latest` and
      # reported :aligned — a false negative that hid real drift.
      a = "registry.fly.io/gbrain-runtime-openclaw:latest@sha256:abc111"
      b = "registry.fly.io/gbrain-runtime-openclaw:latest@sha256:def222"
      assert Drift.compare(a, b) == :drifted
    end

    test "either side missing → unknown (no false drift signal)" do
      assert Drift.compare(nil, "x:1") == :unknown
      assert Drift.compare("x:1", nil) == :unknown
      assert Drift.compare(nil, nil) == :unknown
    end

    test "either side blank → unknown" do
      assert Drift.compare("", "x:1") == :unknown
      assert Drift.compare("   ", "x:1") == :unknown
      assert Drift.compare("x:1", "  ") == :unknown
    end

    test "whitespace is trimmed before comparison" do
      assert Drift.compare("  x:1  ", "x:1") == :aligned
      assert Drift.compare("x:1", "\nx:1\n") == :aligned
    end

    test "non-binary inputs → unknown (defensive)" do
      assert Drift.compare(123, "x:1") == :unknown
      assert Drift.compare(:atom, "x:1") == :unknown
    end
  end

  describe "describe/2" do
    test "returns the comparison + a detail map with both normalized refs" do
      assert {:aligned, %{running: "x:1", expected: "x:1"}} =
               Drift.describe("  x:1 ", "x:1")
    end

    test "drifted carries both refs so the UI can render them" do
      assert {:drifted, %{running: "x:1", expected: "x:2"}} =
               Drift.describe("x:1", "x:2")
    end

    test "unknown carries the present-side ref, nil for the missing one" do
      assert {:unknown, %{running: "x:1", expected: nil}} =
               Drift.describe("x:1", nil)

      assert {:unknown, %{running: nil, expected: "x:1"}} =
               Drift.describe(nil, "x:1")
    end
  end

  describe "scan_runtime_config/0" do
    # The DB-backed surface. Walks every harness with both an
    # entitlement and a machine, comparing runtime-config fields and
    # returning only those harnesses with at least one :drifted field.

    test "returns no rows when entitlement and machine match" do
      org = org_fixture()
      harness = harness_fixture(org)
      machine = machine_fixture(%{status: :running})

      {:ok, _} =
        harness
        |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
        |> GBrain.Repo.update()

      _ent =
        %GBrain.Harnesses.Entitlement{
          harness_id: harness.id,
          docker_image: "img:v1",
          fly_size: "shared-cpu-2x",
          memory_mb: 4096,
          volume_gb: 10
        }
        |> GBrain.Repo.insert!()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.image_ref_changeset("img:v1")
        |> GBrain.Repo.update()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.resource_spec_changeset(%{
          fly_size: "shared-cpu-2x",
          memory_mb: 4096,
          volume_gb: 10
        })
        |> GBrain.Repo.update()

      assert Drift.scan_runtime_config() == []
    end

    test "reports per-field drift on a single harness" do
      org = org_fixture()
      harness = harness_fixture(org)
      machine = machine_fixture(%{status: :running})

      {:ok, _} =
        harness
        |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
        |> GBrain.Repo.update()

      _ent =
        %GBrain.Harnesses.Entitlement{
          harness_id: harness.id,
          docker_image: "img:v2",
          fly_size: "shared-cpu-4x",
          memory_mb: 8192,
          volume_gb: 20
        }
        |> GBrain.Repo.insert!()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.image_ref_changeset("img:v1")
        |> GBrain.Repo.update()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.resource_spec_changeset(%{
          fly_size: "shared-cpu-2x",
          memory_mb: 4096,
          volume_gb: 10
        })
        |> GBrain.Repo.update()

      assert [report] = Drift.scan_runtime_config()
      assert report.harness.id == harness.id

      fields_drifted = Enum.map(report.drifts, & &1.field) |> Enum.sort()
      assert fields_drifted == [:docker_image, :fly_size, :memory_mb, :volume_gb]

      docker_drift = Enum.find(report.drifts, &(&1.field == :docker_image))
      assert docker_drift.expected == "img:v2"
      assert docker_drift.actual == "img:v1"
      assert docker_drift.status == :drifted
    end

    test "treats nil-on-either-side as :unknown (filtered from output)" do
      # Half-backfilled entitlement (some columns set, others nil)
      # should NOT show up as drift on the nil columns — the operator
      # surface stays signal-heavy.
      org = org_fixture()
      harness = harness_fixture(org)
      machine = machine_fixture(%{status: :running})

      {:ok, _} =
        harness
        |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
        |> GBrain.Repo.update()

      _ent =
        %GBrain.Harnesses.Entitlement{
          harness_id: harness.id,
          # only docker_image set; the other runtime fields are nil
          docker_image: "img:v1"
        }
        |> GBrain.Repo.insert!()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.image_ref_changeset("img:v1")
        |> GBrain.Repo.update()

      # Even though the machine has a fly_size, the entitlement's is
      # nil — so the comparison is :unknown and produces no drift row.
      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.resource_spec_changeset(%{
          fly_size: "shared-cpu-2x",
          memory_mb: 4096,
          volume_gb: 10
        })
        |> GBrain.Repo.update()

      assert Drift.scan_runtime_config() == []
    end

    test "skips harnesses without a machine row" do
      # A brain that's pending provisioning has no machine_id; it
      # can't have drift yet because there's nothing deployed to
      # compare against.
      org = org_fixture()
      _harness = harness_fixture(org)

      assert Drift.scan_runtime_config() == []
    end

    test "digest-pinned image_ref vs entitlement on different digest surfaces drift" do
      # The post-#258 contract: `machine.image_ref` carries the
      # resolved digest the platform actually pulled. An operator
      # bumping the entitlement to a newer pinned digest (without
      # rolling the machine yet) should show up as drift here.
      org = org_fixture()
      harness = harness_fixture(org)
      machine = machine_fixture(%{status: :running})

      {:ok, _} =
        harness
        |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
        |> GBrain.Repo.update()

      _ent =
        %GBrain.Harnesses.Entitlement{
          harness_id: harness.id,
          # entitlement pins the newer digest
          docker_image: "registry.fly.io/runtime:latest@sha256:newer"
        }
        |> GBrain.Repo.insert!()

      # machine still carries the older digest from its create-time
      # snapshot — same tag, different content.
      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.image_ref_changeset(
          "registry.fly.io/runtime:latest@sha256:older"
        )
        |> GBrain.Repo.update()

      assert [report] = Drift.scan_runtime_config()
      docker_drift = Enum.find(report.drifts, &(&1.field == :docker_image))
      assert docker_drift.status == :drifted
      assert docker_drift.expected =~ "@sha256:newer"
      assert docker_drift.actual =~ "@sha256:older"
    end
  end
end
