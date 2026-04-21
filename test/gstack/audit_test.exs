defmodule GStack.AuditTest do
  use GStack.DataCase, async: true

  alias GStack.{Audit, Repo}
  alias GStack.Audit.{EnrichmentAudit, TokenMintAudit}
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

  describe "record_enrichment/1" do
    test "inserts a row on success" do
      t = tenant_fixture()

      :ok =
        Audit.record_enrichment(%{
          tenant_id: t.id,
          digest_date: ~D[2026-04-19],
          outcome: :success,
          digests_processed: 2,
          pages_created: 5,
          duration_ms: 18_432
        })

      assert [row] = Repo.all(EnrichmentAudit)
      assert row.tenant_id == t.id
      assert row.outcome == :success
      assert row.pages_created == 5
      assert row.duration_ms == 18_432
    end

    test "records failures with an error reason" do
      t = tenant_fixture()

      :ok =
        Audit.record_enrichment(%{
          tenant_id: t.id,
          digest_date: ~D[2026-04-19],
          outcome: :failed,
          error_reason: "openclaw timeout after 900s"
        })

      assert [row] = Repo.all(EnrichmentAudit)
      assert row.outcome == :failed
      assert row.error_reason =~ "timeout"
    end

    test "swallows errors instead of raising" do
      assert :ok =
               Audit.record_enrichment(%{
                 digest_date: ~D[2026-04-19],
                 outcome: :success
                 # missing required tenant_id
               })
    end
  end
end
