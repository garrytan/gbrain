defmodule GBrain.HarnessControl.SecurityAuditTest do
  @moduledoc """
  Pins the generic-side capability that takes captured boot output
  + a brain and lands one `harness_security_findings` row per
  finding. Dispatches via `client_for/1` so a future hermes runtime
  swaps the parser without touching this code.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.HarnessControl.SecurityAudit
  alias GBrain.Harnesses.SecurityFinding

  @audit_block """
  [entrypoint] bootlog
  [entrypoint] GBRAIN_SECURITY_AUDIT_JSON BEGIN
  {
    "fix": {
      "ok": true,
      "actions": [
        {"checkId": "files.perm_tighten", "severity": "info", "summary": "chmod 600 auth-profiles.json"}
      ]
    },
    "report": {
      "summary": {},
      "findings": [
        {"checkId": "gateway.weak_token", "severity": "critical", "summary": "Short gateway token"},
        {"checkId": "channels.open_group", "severity": "warning", "summary": "Open group policy"}
      ]
    }
  }
  [entrypoint] GBRAIN_SECURITY_AUDIT_JSON END
  """

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    {:ok, brain: brain}
  end

  describe "record_boot_audit/3" do
    test "inserts one row per finding and returns a summary", %{brain: brain} do
      assert {:ok, %{count: 3, auto_fixed: 1, requires_action: 2}} =
               SecurityAudit.record_boot_audit(brain, @audit_block, actor: :system)

      rows = SecurityAudit.list_recent(brain)
      assert length(rows) == 3
      assert Enum.all?(rows, &(&1.runtime == :openclaw))
      assert Enum.any?(rows, &(&1.outcome == :auto_fixed))
      assert Enum.any?(rows, &(&1.outcome == :requires_action))
    end

    test "rejects non-system actors (boot audit is system-only)", %{brain: brain} do
      assert {:error, :forbidden} =
               SecurityAudit.record_boot_audit(brain, @audit_block, actor: :agent)

      assert {:error, :forbidden} =
               SecurityAudit.record_boot_audit(brain, @audit_block, actor: :plugin)

      assert {:error, :forbidden} =
               SecurityAudit.record_boot_audit(brain, @audit_block, actor: {:user, %{id: 1}})
    end

    test "returns the parser error when the boot output has no audit block", %{
      brain: brain
    } do
      assert {:error, :no_marker} =
               SecurityAudit.record_boot_audit(brain, "no audit", actor: :system)
    end

    test "empty audit is a valid outcome (zero rows, zero counts)", %{brain: brain} do
      empty = """
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON BEGIN
      {"fix":{"actions":[]},"report":{"findings":[]}}
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON END
      """

      assert {:ok, %{count: 0}} =
               SecurityAudit.record_boot_audit(brain, empty, actor: :system)

      assert SecurityAudit.list_recent(brain) == []
    end
  end

  describe "list_recent/2" do
    test "filters by outcome when requested", %{brain: brain} do
      {:ok, _} = SecurityAudit.record_boot_audit(brain, @audit_block, actor: :system)

      assert [%SecurityFinding{outcome: :auto_fixed}] =
               SecurityAudit.list_recent(brain, outcome: :auto_fixed)

      required = SecurityAudit.list_recent(brain, outcome: :requires_action)
      assert length(required) == 2
      assert Enum.all?(required, &(&1.outcome == :requires_action))
    end

    test "newest first ordering", %{brain: brain} do
      {:ok, _} = SecurityAudit.record_boot_audit(brain, @audit_block, actor: :system)

      rows = SecurityAudit.list_recent(brain, limit: 10)
      times = Enum.map(rows, & &1.inserted_at)
      assert times == Enum.sort(times, {:desc, DateTime})
    end
  end
end
