defmodule GBrain.Infra.Adapters.FlyClassifyDriftTest do
  @moduledoc """
  Tests `GBrain.Infra.Adapters.Fly.classify_drift/2` — the pure
  classifier behind `Machines.audit_drift/0`. With the per-tenant-app
  shape the classifier walks every `gbrain-app-<id>` app in the org
  and buckets it against the mothership's known machine ids:

    * orphan — Fly app exists but DB has no machine row for that id
    * missing — DB row points at a machine id that has no Fly app
    * unknown — every other app in the org (control plane, runtime
      image registry, anything explicitly allowlisted, etc.)
  """
  use ExUnit.Case, async: false

  alias GBrain.Infra.Adapters.Fly

  setup do
    prev_fly = Application.get_env(:gbrain, :fly)

    on_exit(fn ->
      if prev_fly,
        do: Application.put_env(:gbrain, :fly, prev_fly),
        else: Application.delete_env(:gbrain, :fly)
    end)

    :ok
  end

  describe "classify_drift/2" do
    test "clean: known machine ids each have a matching app, no extras" do
      live = ["gbrain-app-1", "gbrain-app-2", "gbrain-staging"]

      assert %{orphans: [], missing: [], unknown: ["gbrain-staging"]} =
               Fly.classify_drift(live, [1, 2])
    end

    test "flags orphan: gbrain-app-<id> in Fly with no DB row" do
      live = ["gbrain-app-1", "gbrain-app-99"]

      assert %{orphans: ["gbrain-app-99"], missing: [], unknown: []} =
               Fly.classify_drift(live, [1])
    end

    test "flags missing: DB row claims a machine id that has no Fly app" do
      live = ["gbrain-app-1"]

      assert %{orphans: [], missing: [%{name: "gbrain-app-2", machine_id: 2}], unknown: []} =
               Fly.classify_drift(live, [1, 2])
    end

    test "flags unknown: app in org that doesn't match gbrain-app-<id>" do
      live = ["gbrain-app-1", "gbrain-staging", "some-random-app"]

      assert %{unknown: unknown} = Fly.classify_drift(live, [1])
      assert "gbrain-staging" in unknown
      assert "some-random-app" in unknown
    end

    test "respects the operator allowlist" do
      Application.put_env(:gbrain, :fly, allowlisted_apps: ["gbrain-staging-pg"])

      live = ["gbrain-app-1", "gbrain-staging-pg"]

      assert %{unknown: []} = Fly.classify_drift(live, [1])
    end
  end
end
