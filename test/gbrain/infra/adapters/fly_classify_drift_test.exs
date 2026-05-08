defmodule GBrain.Infra.Adapters.FlyClassifyDriftTest do
  @moduledoc """
  Tests `GBrain.Infra.Adapters.Fly.classify_drift/2` — the pure
  classifier behind `Harnesses.audit_tenant_drift/0`. Exercised
  directly so we don't have to stand up a fake adapter just to
  verify the classification rules.

  The classifier compares live tenant-app names to (mothership,
  expected tenants from the brain id list, allowlist) and buckets
  the residue into orphan/missing/unknown.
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
    test "clean: every Fly app matches a known brain; no orphans/missing/unknown" do
      live = ["gbrain-staging", "gbrain-tenant-staging-1"]

      assert %{orphans: [], missing: [], unknown: []} = Fly.classify_drift(live, [1])
    end

    test "flags orphan: tenant app on Fly with no matching brain id" do
      live = ["gbrain-staging", "gbrain-tenant-staging-99"]

      assert %{orphans: ["gbrain-tenant-staging-99"], missing: [], unknown: []} =
               Fly.classify_drift(live, [])
    end

    test "flags missing: known brain but no app on Fly" do
      live = ["gbrain-staging"]
      assert %{missing: [%{name: name, harness_id: 7}]} = Fly.classify_drift(live, [7])
      assert name == "gbrain-tenant-staging-7"
    end

    test "flags unknown: app in org that's not mothership / tenant / allowlisted" do
      live = ["gbrain-staging", "some-random-app"]

      assert %{unknown: ["some-random-app"]} = Fly.classify_drift(live, [])
    end

    test "respects the operator allowlist" do
      Application.put_env(:gbrain, :fly, allowlisted_apps: ["gbrain-staging-pg"])

      live = ["gbrain-staging", "gbrain-staging-pg"]

      assert %{unknown: []} = Fly.classify_drift(live, [])
    end

    test "ignores peer-target tenants (staging audit doesn't claim production-* as orphan)" do
      # Peer-target tenants are another deployment's responsibility.
      # Under target=staging, `is_tenant_app?` returns false for
      # `gbrain-tenant-production-*`, so they don't become orphans.
      # They land in `unknown` — an operator scanning the report sees
      # "that's prod's app" and either allowlists it or moves on.
      live = ["gbrain-staging", "gbrain-tenant-production-42"]

      assert %{orphans: [], unknown: ["gbrain-tenant-production-42"]} =
               Fly.classify_drift(live, [])
    end
  end
end
