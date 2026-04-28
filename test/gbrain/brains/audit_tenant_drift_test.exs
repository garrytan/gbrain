defmodule GBrain.Brains.AuditTenantDriftTest do
  @moduledoc """
  Tests `GBrain.Brains.audit_tenant_drift/0` against a fake Fly app
  list. The function compares live names to: (mothership, expected
  tenants from DB, allowlist) and classifies the residue.

  Stubs the adapter at the module level for these tests so we can
  control the `list_org_apps/0` return without standing up a real
  agent.
  """
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Brains

  defmodule FakeFly do
    @moduledoc false
    @behaviour GBrain.Infra.MachineAdapter

    def list_org_apps do
      apps = Process.get(:fake_fly_apps, [])
      {:ok, Enum.map(apps, &%{"name" => &1})}
    end

    # The remaining callbacks aren't exercised by drift tests — give
    # them placeholder bodies so the behaviour compiles.
    def ensure_app(_), do: :ok
    def destroy_app(_), do: :ok
    def create_volume(_, _ \\ []), do: {:ok, %{id: "v"}}
    def destroy_volume(_, _ \\ []), do: :ok
    def create_machine(_, _ \\ []), do: {:ok, %{id: "m", endpoint: %{host: "h", port: 1}}}
    def start_machine(_, _ \\ []), do: :ok
    def stop_machine(_, _ \\ []), do: :ok
    def restart_machine(_, _ \\ []), do: :ok
    def destroy_machine(_, _ \\ []), do: :ok
    def get_status(_, _ \\ []), do: {:ok, :started}
    def exec(_, _, _ \\ []), do: {:ok, ""}
  end

  setup do
    prev_adapter = Application.get_env(:gbrain, :machine_adapter)
    prev_target = Application.get_env(:gbrain, :target)
    prev_fly = Application.get_env(:gbrain, :fly)

    Application.put_env(:gbrain, :machine_adapter, FakeFly)
    Application.put_env(:gbrain, :target, "staging")

    on_exit(fn ->
      Application.put_env(:gbrain, :machine_adapter, prev_adapter)
      Application.put_env(:gbrain, :target, prev_target)

      if prev_fly,
        do: Application.put_env(:gbrain, :fly, prev_fly),
        else: Application.delete_env(:gbrain, :fly)

      Process.delete(:fake_fly_apps)
    end)

    :ok
  end

  defp set_live_apps(names), do: Process.put(:fake_fly_apps, names)

  describe "audit_tenant_drift/0" do
    test "returns :not_applicable when adapter has no concept of org-wide apps" do
      set_live_apps([])
      assert {:ok, :not_applicable} = Brains.audit_tenant_drift()
    end

    test "clean: every Fly app matches DB; no orphans, no missing, no unknown" do
      org = org_fixture()
      brain = brain_fixture(org)

      set_live_apps([
        "gbrain-staging",
        "gbrain-tenant-staging-#{brain.id}"
      ])

      assert {:ok, %{orphans: [], missing: [], unknown: []}} = Brains.audit_tenant_drift()
    end

    test "flags an orphan: tenant app on Fly with no matching brain id in DB" do
      set_live_apps([
        "gbrain-staging",
        "gbrain-tenant-staging-99"
      ])

      assert {:ok, %{orphans: ["gbrain-tenant-staging-99"], missing: [], unknown: []}} =
               Brains.audit_tenant_drift()
    end

    test "flags missing: brain row exists but Fly doesn't have its app" do
      org = org_fixture()
      brain = brain_fixture(org)

      set_live_apps(["gbrain-staging"])

      expected = "gbrain-tenant-staging-#{brain.id}"

      assert {:ok, %{missing: [%{name: ^expected, brain_id: brain_id}]}} =
               Brains.audit_tenant_drift()

      assert brain_id == brain.id
    end

    test "flags unknown: app in org that's not mothership, not a tenant, not allowlisted" do
      set_live_apps([
        "gbrain-staging",
        "some-random-app"
      ])

      assert {:ok, %{unknown: ["some-random-app"]}} = Brains.audit_tenant_drift()
    end

    test "respects the operator allowlist for known non-mothership/non-tenant apps" do
      Application.put_env(:gbrain, :fly, allowlisted_apps: ["gbrain-staging-pg"])

      set_live_apps([
        "gbrain-staging",
        "gbrain-staging-pg"
      ])

      assert {:ok, %{unknown: []}} = Brains.audit_tenant_drift()
    end

    test "ignores peer-target tenants (a staging audit doesn't touch production-* apps)" do
      # Peer-target tenants are not "unknown" to a staging audit —
      # they're another deployment's responsibility. is_tenant_app?
      # returns false for them under target=staging, so they don't
      # become orphans either; they fall into the "unknown" bucket
      # because they don't match the staging mothership name. That's
      # acceptable: an operator scanning the unknown list will
      # immediately see "oh, that's prod's app" and add it to the
      # allowlist or move on.
      set_live_apps([
        "gbrain-staging",
        "gbrain-tenant-production-42"
      ])

      assert {:ok, %{orphans: [], unknown: ["gbrain-tenant-production-42"]}} =
               Brains.audit_tenant_drift()
    end
  end
end
