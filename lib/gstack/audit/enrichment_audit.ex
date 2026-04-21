defmodule GStack.Audit.EnrichmentAudit do
  @moduledoc """
  One row per enrich-one-day.sh invocation (both the first-boot catch-up
  burst and the 3-hour steady-state loop). Used for per-tenant cost +
  latency observability of the ingestion pipeline.
  """
  use Ecto.Schema
  import Ecto.Changeset

  @outcomes ~w(success failed timeout skipped)a

  schema "enrichment_audit" do
    field :tenant_id, :integer
    field :digest_date, :date
    field :outcome, Ecto.Enum, values: @outcomes
    field :digests_processed, :integer
    field :pages_created, :integer
    field :duration_ms, :integer
    field :error_reason, :string

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  def changeset(record, attrs) do
    record
    |> cast(attrs, [
      :tenant_id, :digest_date, :outcome,
      :digests_processed, :pages_created, :duration_ms, :error_reason
    ])
    |> validate_required([:tenant_id, :digest_date, :outcome])
  end

  def outcomes, do: @outcomes
end
