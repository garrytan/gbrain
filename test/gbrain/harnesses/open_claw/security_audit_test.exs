defmodule GBrain.Harnesses.OpenClaw.SecurityAuditTest do
  @moduledoc """
  Pins openclaw audit-JSON extraction + normalisation. Covers:

    - Sentinel markers — extracted block ignores everything else in
      the captured boot stream.
    - `--fix` actions become `:auto_fixed` findings.
    - `report.findings` become `:requires_action` findings.
    - Missing severity / summary / checkId don't crash the parser.
    - Unparseable JSON returns `{:error, :invalid_json}` instead of
      raising — the boot scraper has to keep going.
  """

  use ExUnit.Case, async: true

  alias GBrain.Harnesses.OpenClaw.SecurityAudit

  describe "extract_json/1" do
    test "pulls the JSON block from a boot stream" do
      output = """
      [entrypoint] WARNING: ANTHROPIC_API_KEY not set
      [entrypoint] starting temp postgres for bootstrap
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON BEGIN
      {"fix":{"ok":true,"actions":[]},"report":{"summary":{},"findings":[]}}
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON END
      [supervisord] running
      """

      assert {:ok,
              %{
                "fix" => %{"ok" => true},
                "report" => %{"summary" => _, "findings" => []}
              }} = SecurityAudit.extract_json(output)
    end

    test "returns :no_marker when the begin marker is absent" do
      assert {:error, :no_marker} = SecurityAudit.extract_json("no audit here\n")
    end

    test "returns :unterminated when only the begin marker is present" do
      output = """
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON BEGIN
      {"fix": ...
      """

      assert {:error, :unterminated} = SecurityAudit.extract_json(output)
    end

    test "returns :invalid_json when the block isn't parseable" do
      output = """
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON BEGIN
      not actually json {
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON END
      """

      assert {:error, :invalid_json} = SecurityAudit.extract_json(output)
    end
  end

  describe "to_findings/1" do
    test "maps fix.actions to :auto_fixed findings" do
      parsed = %{
        "fix" => %{
          "ok" => true,
          "actions" => [
            %{
              "checkId" => "files.perm_tighten",
              "severity" => "warning",
              "summary" => "Tightened perms on auth-profiles.json"
            }
          ]
        },
        "report" => %{"findings" => []}
      }

      [finding] = SecurityAudit.to_findings(parsed)
      assert finding.outcome == :auto_fixed
      assert finding.runtime == :openclaw
      assert finding.check_id == "files.perm_tighten"
      assert finding.severity == :warning
      assert finding.summary =~ "Tightened perms"
    end

    test "maps report.findings to :requires_action findings" do
      parsed = %{
        "fix" => %{"actions" => []},
        "report" => %{
          "findings" => [
            %{
              "checkId" => "gateway.bind.lan_without_auth",
              "severity" => "critical",
              "summary" => "Gateway is LAN-bound without an auth token"
            }
          ]
        }
      }

      [finding] = SecurityAudit.to_findings(parsed)
      assert finding.outcome == :requires_action
      assert finding.severity == :critical
      assert finding.check_id == "gateway.bind.lan_without_auth"
    end

    test "preserves the full raw row on each finding for forensics" do
      parsed = %{
        "fix" => %{"actions" => []},
        "report" => %{
          "findings" => [
            %{
              "checkId" => "x",
              "severity" => "info",
              "summary" => "y",
              "detail" => "lots of detail",
              "remediation" => "edit foo to bar"
            }
          ]
        }
      }

      [finding] = SecurityAudit.to_findings(parsed)
      assert finding.raw["detail"] == "lots of detail"
      assert finding.raw["remediation"] == "edit foo to bar"
    end

    test "defaults missing severity / summary / checkId without crashing" do
      parsed = %{"fix" => %{"actions" => [%{}]}, "report" => %{"findings" => []}}

      [finding] = SecurityAudit.to_findings(parsed)
      assert finding.check_id == "unknown"
      assert finding.summary == "(no summary)"
      # Unknown severity defaults to :warning (don't lose the row).
      assert finding.severity == :warning
    end

    test "handles a fully empty audit result" do
      parsed = %{"fix" => %{"actions" => []}, "report" => %{"findings" => []}}
      assert SecurityAudit.to_findings(parsed) == []
    end

    test "tolerates a missing fix or report section" do
      assert SecurityAudit.to_findings(%{"report" => %{"findings" => []}}) == []
      assert SecurityAudit.to_findings(%{"fix" => %{"actions" => []}}) == []
      assert SecurityAudit.to_findings(%{}) == []
    end
  end
end
