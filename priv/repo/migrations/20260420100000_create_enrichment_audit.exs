defmodule GStack.Repo.Migrations.CreateEnrichmentAudit do
  @moduledoc """
  Audit trail for email-enrich-loop runs per tenant. Each row records one
  attempted enrichment of a single day's digests, including how long it
  took, how many pages the agent wrote, and whether it succeeded. Gives
  operators a per-tenant cost + latency view of the ingestion pipeline.
  """
  use Ecto.Migration

  def change do
    create table(:enrichment_audit) do
      add :tenant_id, references(:tenants, on_delete: :nilify_all), null: false
      add :digest_date, :date, null: false
      add :outcome, :string, null: false
      add :digests_processed, :integer
      add :pages_created, :integer
      add :duration_ms, :integer
      add :error_reason, :string

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create index(:enrichment_audit, [:tenant_id, :inserted_at])
    create index(:enrichment_audit, [:digest_date])
  end
end
