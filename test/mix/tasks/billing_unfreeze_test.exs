defmodule Mix.Tasks.Gbrain.Billing.UnfreezeTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Billing.Unfreeze

  describe "run/1" do
    test "clears credit_frozen + reason on a frozen org" do
      org = org_fixture()
      :ok = GBrain.Credits.freeze_org_credits(org.id, "test pause")

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)
        Unfreeze.run(["ORG=#{org.id}"])
      end)

      org = GBrain.Repo.get!(GBrain.Orgs.Org, org.id)
      refute org.credit_frozen
      assert is_nil(org.credit_frozen_reason)
    end

    test "missing ORG raises Mix.Error" do
      assert_raise Mix.Error, ~r/ORG=<id> is required/, fn ->
        Unfreeze.run([])
      end
    end

    test "unknown ORG raises Mix.Error" do
      assert_raise Mix.Error, ~r/org -1 not found/, fn ->
        Unfreeze.run(["ORG=-1"])
      end
    end

    # The already-unfrozen branch calls System.halt(0) which would
    # kill the test runner — exercised via the staging smoke test
    # instead. Documented inline so a future refactor doesn't think
    # we forgot the test.
  end
end
