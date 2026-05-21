defmodule Mix.Tasks.Gbrain.Billing.FreezeTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Billing.Freeze

  describe "run/1" do
    test "freezes the org credits with the given reason" do
      org = org_fixture()

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)
        Freeze.run(["ORG=#{org.id}", "REASON=customer requested pause"])
      end)

      assert %{credit_frozen: true, credit_frozen_reason: "customer requested pause"} =
               GBrain.Repo.get!(GBrain.Orgs.Org, org.id)
               |> Map.take([
                 :credit_frozen,
                 :credit_frozen_reason
               ])
    end

    test "REASON defaults to 'manual_freeze:ministry' when blank" do
      org = org_fixture()

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)
        Freeze.run(["ORG=#{org.id}"])
      end)

      org = GBrain.Repo.get!(GBrain.Orgs.Org, org.id)
      assert org.credit_frozen == true
      assert org.credit_frozen_reason == "manual_freeze:ministry"
    end

    test "missing ORG raises a clear Mix error" do
      assert_raise Mix.Error, ~r/ORG=<id> is required/, fn ->
        Freeze.run([])
      end
    end

    test "non-integer ORG raises a clear Mix error" do
      assert_raise Mix.Error, ~r/ORG=<id> is required/, fn ->
        Freeze.run(["ORG=not-a-number"])
      end
    end
  end
end
