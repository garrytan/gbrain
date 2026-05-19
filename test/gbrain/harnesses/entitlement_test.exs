defmodule GBrain.Harnesses.EntitlementTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses.Entitlement

  describe "changeset/1" do
    test "accepts runtime config fields and snapshots them onto the row" do
      # Per docs/plans/decouple-brain-config-from-plans.md, the
      # entitlement is the source of truth for runtime config.
      # `changeset/1` is what the Stripe webhook / comp-grant
      # provisioner uses at creation; verify the fields make it
      # through.
      attrs = %{
        harness_id: 1,
        plan_id: "explorer",
        allowance_cents: 10_000,
        docker_image: "registry.fly.io/gbrain-runtime-openclaw:abc123",
        fly_size: "shared-cpu-2x",
        memory_mb: 4096,
        volume_gb: 10
      }

      cs = Entitlement.changeset(attrs)

      assert cs.valid?
      assert cs.changes.docker_image == "registry.fly.io/gbrain-runtime-openclaw:abc123"
      assert cs.changes.fly_size == "shared-cpu-2x"
      assert cs.changes.memory_mb == 4096
      assert cs.changes.volume_gb == 10
    end

    test "runtime fields are optional (legacy rows / comp grants)" do
      cs = Entitlement.changeset(%{harness_id: 1})
      assert cs.valid?
      refute Map.has_key?(cs.changes, :memory_mb)
    end

    test "rejects non-positive memory_mb / volume_gb" do
      cs = Entitlement.changeset(%{harness_id: 1, memory_mb: 0, volume_gb: -1})
      refute cs.valid?
      errors = errors_on(cs)
      assert "must be greater than 0" in errors.memory_mb
      assert "must be greater than 0" in errors.volume_gb
    end
  end

  describe "update_changeset/2" do
    test "carries runtime fields through" do
      ent = %Entitlement{harness_id: 1}

      cs =
        Entitlement.update_changeset(ent, %{
          docker_image: "registry.fly.io/gbrain-runtime-openclaw:def456",
          fly_size: "performance-4x",
          memory_mb: 8192,
          volume_gb: 20
        })

      assert cs.valid?
      assert cs.changes.fly_size == "performance-4x"
      assert cs.changes.memory_mb == 8192
    end
  end
end
