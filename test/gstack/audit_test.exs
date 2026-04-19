defmodule GStack.AuditTest do
  use GStack.DataCase, async: true

  alias GStack.{Audit, Repo}
  alias GStack.Audit.TokenMintAudit
  import GStack.TestHelpers

  describe "record_token_mint/1" do
    test "inserts a row on success" do
      t = tenant_fixture()

      :ok =
        Audit.record_token_mint(%{
          tenant_id: t.id,
          account_email: "a@example.com",
          outcome: :success,
          scope: "gmail.readonly"
        })

      assert [row] = Repo.all(TokenMintAudit)
      assert row.tenant_id == t.id
      assert row.account_email == "a@example.com"
      assert row.outcome == :success
    end

    test "records failures too (forensic trail)" do
      t = tenant_fixture()

      :ok =
        Audit.record_token_mint(%{
          tenant_id: t.id,
          account_email: "nope@example.com",
          outcome: :not_connected
        })

      assert [row] = Repo.all(TokenMintAudit)
      assert row.outcome == :not_connected
    end

    test "swallows errors instead of raising (audit never breaks the caller)" do
      # Missing required tenant_id — changeset will reject. Function must not raise.
      assert :ok =
               Audit.record_token_mint(%{
                 account_email: "x@x.com",
                 outcome: :success
               })
    end
  end
end
