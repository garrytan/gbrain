defmodule GBrain.Infra.Adapters.FlyClassifyDriftTest do
  @moduledoc """
  Tests `GBrain.Infra.Adapters.Fly.classify_drift/2` — the pure
  classifier behind `Harnesses.audit_tenant_drift/0`. In the unified-
  machines design the classifier only buckets `unknown` (apps in the
  org that aren't the mothership / shared tenant app / allowlisted) —
  per-machine drift on the shared app is its own concern handled by
  the Machines API directly.
  """
  use ExUnit.Case, async: false

  alias GBrain.Infra.Adapters.Fly

  setup do
    prev_target = Application.get_env(:gbrain, :target)
    prev_fly = Application.get_env(:gbrain, :fly)

    Application.put_env(:gbrain, :target, "staging")

    on_exit(fn ->
      Application.put_env(:gbrain, :target, prev_target)

      if prev_fly,
        do: Application.put_env(:gbrain, :fly, prev_fly),
        else: Application.delete_env(:gbrain, :fly)
    end)

    :ok
  end

  describe "classify_drift/2" do
    test "clean: org has only mothership + shared tenant app" do
      live = ["gbrain-staging", "gbrain-machines-staging"]

      assert %{orphans: [], missing: [], unknown: []} = Fly.classify_drift(live, [])
    end

    test "flags unknown: app in org that's not mothership / shared / allowlisted" do
      live = ["gbrain-staging", "gbrain-machines-staging", "some-random-app"]

      assert %{unknown: ["some-random-app"]} = Fly.classify_drift(live, [])
    end

    test "respects the operator allowlist" do
      Application.put_env(:gbrain, :fly, allowlisted_apps: ["gbrain-staging-pg"])

      live = ["gbrain-staging", "gbrain-machines-staging", "gbrain-staging-pg"]

      assert %{unknown: []} = Fly.classify_drift(live, [])
    end

    test "treats peer-target shared apps as unknown (operator concern)" do
      live = ["gbrain-staging", "gbrain-machines-staging", "gbrain-machines-production"]

      assert %{orphans: [], unknown: ["gbrain-machines-production"]} =
               Fly.classify_drift(live, [])
    end
  end
end
