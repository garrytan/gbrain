defmodule Mix.Tasks.Gbrain.Entitlements.BackfillRuntimeConfigTest do
  use GBrain.DataCase, async: true

  alias Mix.Tasks.Gbrain.Entitlements.BackfillRuntimeConfig
  alias GBrain.Harnesses.Entitlement

  describe "needs_backfill?/1" do
    test "true when any runtime column is nil" do
      assert BackfillRuntimeConfig.needs_backfill?(%Entitlement{
               docker_image: "x",
               fly_size: "y",
               memory_mb: nil,
               volume_gb: 10
             })
    end

    test "false when every runtime column is set" do
      refute BackfillRuntimeConfig.needs_backfill?(%Entitlement{
               docker_image: "x",
               fly_size: "y",
               memory_mb: 4096,
               volume_gb: 10
             })
    end

    test "true for a brand-new entitlement (all nil)" do
      assert BackfillRuntimeConfig.needs_backfill?(%Entitlement{})
    end
  end

  describe "fill_for/2" do
    test "returns plan values only for nil columns on the entitlement" do
      ent = %Entitlement{memory_mb: 8192, fly_size: nil}
      plan = GBrain.Plans.get("explorer")

      fill = BackfillRuntimeConfig.fill_for(ent, plan)

      # fly_size is nil on ent → filled from plan
      assert Map.has_key?(fill, :fly_size)
      assert fill.fly_size == plan.fly.size

      # memory_mb is set on ent → not in fill (we never overwrite)
      refute Map.has_key?(fill, :memory_mb)
    end

    test "docker_image uses the resolved value (applies :runtime_image_overrides)" do
      # Regression test for the prod mishap: backfill stamped the
      # raw plan-file image string, ignoring `:runtime_image_overrides`,
      # so entitlements drifted from their machines on every prod
      # brain (entitled `…openclaw:latest`, running `…openclaw-prod:latest`).
      ent = %Entitlement{docker_image: nil}
      plan = GBrain.Plans.get("explorer")

      prior = Application.get_env(:gbrain, :runtime_image_overrides, %{})

      Application.put_env(:gbrain, :runtime_image_overrides, %{
        plan.docker.image => "registry.fly.io/test-override:abc"
      })

      on_exit(fn -> Application.put_env(:gbrain, :runtime_image_overrides, prior) end)

      fill = BackfillRuntimeConfig.fill_for(ent, plan)
      assert fill.docker_image == "registry.fly.io/test-override:abc"
    end

    test "returns empty map when nothing needs filling" do
      ent = %Entitlement{
        docker_image: "img",
        fly_size: "shared-cpu-2x",
        memory_mb: 4096,
        volume_gb: 10
      }

      plan = GBrain.Plans.get("explorer")
      assert BackfillRuntimeConfig.fill_for(ent, plan) == %{}
    end

    test "omits keys the plan itself doesn't carry" do
      # BYOK plan has different shape; whatever fields it lacks must
      # NOT show up in the fill (no `key: nil` keys leaking through).
      ent = %Entitlement{}
      plan = GBrain.Plans.get("bring-your-own-key")

      fill = BackfillRuntimeConfig.fill_for(ent, plan)
      refute Enum.any?(fill, fn {_, v} -> is_nil(v) end)
    end
  end
end
