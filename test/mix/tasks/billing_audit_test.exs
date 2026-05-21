defmodule Mix.Tasks.Gbrain.Billing.AuditTest do
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Billing.Audit

  describe "run/1" do
    test "clean ledger → '✓ Clean. Cache matches the ledger.'" do
      org = org_fixture()

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Audit.run(["ORG=#{org.id}"])
        end)

      assert out =~ "Billing audit"
      assert out =~ "Clean."
    end

    test "missing ORG → Mix.raise" do
      assert_raise Mix.Error, ~r/ORG=<id> is required/, fn ->
        Audit.run([])
      end
    end

    test "unknown ORG → Mix.raise" do
      assert_raise Mix.Error, ~r/org -1 not found/, fn ->
        Audit.run(["ORG=-1"])
      end
    end
  end
end
