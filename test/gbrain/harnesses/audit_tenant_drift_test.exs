defmodule GBrain.Harnesses.AuditTenantDriftTest do
  @moduledoc """
  `Harnesses.audit_tenant_drift/0` delegates the real classification
  work to the configured adapter's `audit_drift/1` callback. The
  Brains-level test only verifies the delegation: when the adapter
  reports `:not_applicable`, Brains passes it through.

  The full classification rules live in
  `GBrain.Infra.Adapters.FlyClassifyDriftTest` against the pure
  classifier — no fake adapter needed.
  """
  use GBrain.DataCase, async: false

  alias GBrain.Harnesses
  alias GBrain.Infra.Adapters.Stub

  setup do
    prev_adapter = Application.get_env(:gbrain, :machine_adapter)
    Application.put_env(:gbrain, :machine_adapter, Stub)

    {:ok, agent} = Stub.start_link()

    on_exit(fn ->
      Application.put_env(:gbrain, :machine_adapter, prev_adapter)
    end)

    {:ok, agent: agent}
  end

  describe "audit_tenant_drift/0" do
    test "delegates to the configured adapter and surfaces :not_applicable", %{agent: agent} do
      Stub.with_agent(agent, fn ->
        assert {:ok, :not_applicable} = Harnesses.audit_tenant_drift()
      end)
    end
  end
end
