defmodule Mix.Tasks.Gbrain.Entitlements.BackfillRuntimeConfigTest do
  # async: false — `run/1` flips global Mix.shell() output via
  # ExUnit.CaptureIO, and we read/write Application env for
  # :runtime_image_overrides. Both are process-global.
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO
  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Entitlements.BackfillRuntimeConfig
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Repo

  # Capture both stdout (Mix.shell().info) and stderr-ish error output
  # in one buffer so assertions can grep across the full task output.
  defp run_task(args) do
    capture_io(fn -> BackfillRuntimeConfig.run(args) end)
  end

  # Insert an entitlement directly — bypassing `Harnesses.record_entitlement/3`
  # which would snapshot the plan's runtime config on the way in. We're
  # backfilling the legacy shape where that snapshot didn't happen.
  defp legacy_entitlement!(harness, attrs) do
    base = %{harness_id: harness.id}

    Repo.insert!(struct(Entitlement, Map.merge(base, Map.new(attrs))))
  end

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
        plan_id: "explorer",
        allowance_cents: 10_000,
        docker_image: "img",
        fly_size: "shared-cpu-2x",
        memory_mb: 4096,
        volume_gb: 10
      }

      plan = GBrain.Plans.get("explorer")
      assert BackfillRuntimeConfig.fill_for(ent, plan) == %{}
    end

    test "fills plan_id + allowance_cents for the legacy paid-but-no-plan shape" do
      # This is the shape that bit ent 1 on prod (paid Stripe sub,
      # nil plan_id, invisible to MRR). The backfill should fill
      # both plan_id and allowance_cents alongside the runtime
      # columns.
      ent = %Entitlement{
        stripe_subscription_id: "sub_legacy",
        plan_id: nil,
        allowance_cents: nil
      }

      plan = GBrain.Plans.get("explorer")
      fill = BackfillRuntimeConfig.fill_for(ent, plan)

      assert fill.plan_id == "explorer"
      assert fill.allowance_cents == plan.inference.allowance_cents
    end

    test "needs_backfill?/1 catches a paid-but-no-plan entitlement" do
      paid_legacy = %Entitlement{
        stripe_subscription_id: "sub_legacy",
        plan_id: nil,
        # runtime columns all set, but plan_id is missing
        docker_image: "img",
        fly_size: "shared-cpu-2x",
        memory_mb: 4096,
        volume_gb: 10
      }

      assert BackfillRuntimeConfig.needs_backfill?(paid_legacy)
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

  describe "run/1" do
    test "empty DB prints the zero-row banner and finishes clean" do
      output = run_task([])

      assert output =~ "[backfill] 0 entitlements"
      assert output =~ "dry-run"
      assert output =~ "touched=0 already_filled=0"
    end

    test "dry-run announces touched rows but writes nothing" do
      org = org_fixture()
      harness = harness_fixture(org)

      ent = legacy_entitlement!(harness, %{plan_id: "explorer"})

      output = run_task([])

      assert output =~ "1 entitlements"
      assert output =~ "dry-run"
      assert output =~ "[touch] ent #{ent.id} harness=#{harness.id}"
      assert output =~ "touched=1 already_filled=0"

      # Critical: nothing was persisted.
      reloaded = Repo.get!(Entitlement, ent.id)
      assert is_nil(reloaded.docker_image)
      assert is_nil(reloaded.fly_size)
      assert is_nil(reloaded.memory_mb)
      assert is_nil(reloaded.volume_gb)
    end

    test "--apply stamps runtime columns from the plan" do
      org = org_fixture()
      harness = harness_fixture(org)
      ent = legacy_entitlement!(harness, %{plan_id: "explorer"})

      output = run_task(["--apply"])

      assert output =~ "APPLYING"
      assert output =~ "touched=1 already_filled=0"

      plan = GBrain.Plans.get("explorer")
      reloaded = Repo.get!(Entitlement, ent.id)

      assert reloaded.docker_image == GBrain.Plans.docker_image(plan)
      assert reloaded.fly_size == plan.fly.size
      assert reloaded.memory_mb == plan.fly.memory_mb
      assert reloaded.volume_gb == plan.fly.volume_gb
    end

    test "--apply backfills plan_id + allowance for paid legacy rows" do
      # This is the prod ent-1 shape: paid Stripe sub, nil plan_id —
      # invisible to MRR. After backfill, plan_id should be the default
      # ("explorer") and allowance_cents stamped from the plan.
      org = org_fixture()
      harness = harness_fixture(org)

      ent =
        legacy_entitlement!(harness, %{
          stripe_subscription_id: "sub_legacy_run",
          plan_id: nil,
          allowance_cents: nil
        })

      _output = run_task(["--apply"])

      reloaded = Repo.get!(Entitlement, ent.id)
      assert reloaded.plan_id == "explorer"
      plan = GBrain.Plans.get("explorer")
      assert reloaded.allowance_cents == plan.inference.allowance_cents
    end

    test "already-filled rows are skipped and counted as already_filled" do
      org = org_fixture()
      harness = harness_fixture(org)
      plan = GBrain.Plans.get("explorer")

      filled =
        legacy_entitlement!(harness, %{
          plan_id: "explorer",
          allowance_cents: plan.inference.allowance_cents,
          docker_image: "preset/image:locked",
          fly_size: plan.fly.size,
          memory_mb: plan.fly.memory_mb,
          volume_gb: plan.fly.volume_gb
        })

      output = run_task(["--apply"])

      assert output =~ "touched=0 already_filled=1"
      # No [touch] line for this entitlement.
      refute output =~ "[touch] ent #{filled.id}"

      # Pre-existing docker_image was not overwritten.
      reloaded = Repo.get!(Entitlement, filled.id)
      assert reloaded.docker_image == "preset/image:locked"
    end

    test "warns when the entitlement's plan_id doesn't resolve to a plan" do
      org = org_fixture()
      harness = harness_fixture(org)
      ent = legacy_entitlement!(harness, %{plan_id: "does-not-exist"})

      output = run_task(["--apply"])

      assert output =~ "[skip] ent #{ent.id}"
      assert output =~ ~s(plan "does-not-exist" not found)

      # The skip warning still gets counted against "touched" because
      # the row needs backfill — it just can't be filled. Make sure
      # nothing was written.
      reloaded = Repo.get!(Entitlement, ent.id)
      assert is_nil(reloaded.docker_image)
      assert is_nil(reloaded.fly_size)
    end

    test "nil plan_id falls back to the default plan (explorer)" do
      org = org_fixture()
      harness = harness_fixture(org)
      # Brand-new entitlement, no plan_id, no stripe sub — the
      # `runtime_missing?` branch picks it up and the run loop falls
      # back to the default plan.
      ent = legacy_entitlement!(harness, %{plan_id: nil})

      output = run_task(["--apply"])

      assert output =~ "[touch] ent #{ent.id}"

      plan = GBrain.Plans.get("explorer")
      reloaded = Repo.get!(Entitlement, ent.id)
      assert reloaded.docker_image == GBrain.Plans.docker_image(plan)
      assert reloaded.plan_id == "explorer"
    end
  end
end
