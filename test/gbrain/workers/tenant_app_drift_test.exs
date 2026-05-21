defmodule GBrain.Workers.TenantAppDriftTest do
  @moduledoc """
  Worker perform/1 over `Harnesses.audit_tenant_drift/0`. The audit
  itself is covered in `audit_tenant_drift_test.exs`; here we pin the
  worker glue:

    - {:ok, :not_applicable} → :ok (Docker/Stub no-op)
    - {:ok, empty drift} → :ok + info log
    - {:ok, findings} → :ok + warning logs per non-empty bucket
    - {:error, _} → :ok + error log (no Oban retry storm)
  """

  use GBrain.DataCase, async: false

  alias GBrain.Workers.TenantAppDrift

  describe "perform/1" do
    test ":ok when the active adapter returns :not_applicable" do
      # Docker adapter (test default) returns :not_applicable from
      # audit_drift, which Harnesses.audit_tenant_drift propagates.
      job = %Oban.Job{args: %{}}
      assert :ok = TenantAppDrift.perform(job)
    end

    test ":ok + info log when drift report is empty across all buckets" do
      # Force the audit through a stub adapter that returns an empty
      # drift report so we hit the "nothing to flag" info-log branch.
      defmodule EmptyDriftAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate create_machine(name, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate destroy_volume(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate destroy_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate start_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate stop_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate restart_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate get_status(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate machine_health(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate endpoint(name, opts, port), to: GBrain.Infra.Adapters.Stub
        defdelegate exec(id, cmd, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate inspect_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate list_org_apps(), to: GBrain.Infra.Adapters.Stub
        def audit_drift(_), do: {:ok, %{orphans: [], missing: [], unknown: []}}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, EmptyDriftAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      # Just verify the worker returns :ok on the empty-drift branch.
      # The info-level log line is dropped by the :warning Logger
      # level in test/config — pinning the literal would test the
      # logger config, not the worker.
      assert :ok = TenantAppDrift.perform(%Oban.Job{args: %{}})
    end

    test ":ok + warning logs when drift has findings" do
      defmodule FindingsAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate create_machine(name, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate destroy_volume(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate destroy_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate start_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate stop_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate restart_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate get_status(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate machine_health(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate endpoint(name, opts, port), to: GBrain.Infra.Adapters.Stub
        defdelegate exec(id, cmd, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate inspect_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate list_org_apps(), to: GBrain.Infra.Adapters.Stub

        def audit_drift(_),
          do:
            {:ok,
             %{
               orphans: ["gbrain-app-999"],
               missing: [],
               unknown: ["mystery-app"]
             }}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, FindingsAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert :ok = TenantAppDrift.perform(%Oban.Job{args: %{}})
        end)

      assert log =~ "orphan tenant apps"
      assert log =~ "gbrain-app-999"
      assert log =~ "unknown apps"
      assert log =~ "mystery-app"
      # Missing bucket is empty — no warning fired for it.
      refute log =~ "missing tenant apps"
    end

    test ":ok + error log when the underlying audit returns {:error, _}" do
      defmodule FailingAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate create_machine(name, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate destroy_volume(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate destroy_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate start_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate stop_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate restart_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate get_status(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate machine_health(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate endpoint(name, opts, port), to: GBrain.Infra.Adapters.Stub
        defdelegate exec(id, cmd, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate inspect_machine(id, opts), to: GBrain.Infra.Adapters.Stub
        defdelegate list_org_apps(), to: GBrain.Infra.Adapters.Stub
        def audit_drift(_), do: {:error, :network_error}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, FailingAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert :ok = TenantAppDrift.perform(%Oban.Job{args: %{}})
        end)

      assert log =~ "[drift] audit failed"
      assert log =~ ":network_error"
    end
  end
end
