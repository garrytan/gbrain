defmodule Mix.Tasks.Gbrain.Billing.GrantTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Billing.Grant

  describe "run/1" do
    test "grants the requested cents to the org and writes a ledger row" do
      org = org_fixture()

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)
        Grant.run(["ORG=#{org.id}", "CENTS=5000", "NOTE=refund — case 1234"])
      end)

      assert GBrain.Repo.get!(GBrain.Orgs.Org, org.id).customer_credits_cents == 5000

      # A credit_transactions row landed with the admin_grant kind.
      [row | _] =
        GBrain.Repo.all(
          from(t in GBrain.Credits.CreditTransaction,
            where: t.org_id == ^org.id and t.kind == "admin_grant",
            order_by: [desc: t.id],
            limit: 1
          )
        )

      assert row.amount_cents == 5000
      assert row.source == "ministry"
      assert row.metadata["note"] == "refund — case 1234"
    end

    test "missing ORG raises Mix.Error" do
      assert_raise Mix.Error, ~r/ORG=<id> is required/, fn ->
        Grant.run(["CENTS=1000"])
      end
    end

    test "missing CENTS raises Mix.Error" do
      org = org_fixture()

      assert_raise Mix.Error, ~r/CENTS=<positive integer> is required/, fn ->
        Grant.run(["ORG=#{org.id}"])
      end
    end

    test "zero or negative CENTS raises Mix.Error" do
      org = org_fixture()

      assert_raise Mix.Error, ~r/CENTS=<positive integer> is required/, fn ->
        Grant.run(["ORG=#{org.id}", "CENTS=0"])
      end
    end
  end

  import Ecto.Query, only: [from: 2]
end
