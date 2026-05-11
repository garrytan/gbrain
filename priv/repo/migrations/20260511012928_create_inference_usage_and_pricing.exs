defmodule GBrain.Repo.Migrations.CreateInferenceUsageAndPricing do
  @moduledoc """
  `inference_usage` — one row per provider call across both consumer
  kinds (brain or harness). The `(consumer_type, consumer_id)` pair is
  polymorphic over CONSUMERS (who made the call), not over providers.
  See `feedback_per_agent_tables.md`: providers stay distinct
  ("anthropic"/"openai" as a column, not a table), but consumer kind
  is a tag because the underlying call is the same shape.

  `cost_cents` is intentionally absent — costs are computed on read
  from `inference_pricing` so price corrections apply retroactively
  without backfilling.

  `inference_pricing` is time-banded: prices change, and historical
  rows must keep computing against the price that was in effect when
  the call happened (`valid_from <= usage.inserted_at`).

  Seeds: hand-maintained via `mix gbrain.inference.pricing.seed` —
  not in the migration, so prices can be updated independently.
  """
  use Ecto.Migration

  def change do
    create table(:inference_usage) do
      add :consumer_type, :string, null: false
      add :consumer_id, :integer, null: false
      add :provider, :string, null: false
      add :model, :string, null: false
      add :endpoint, :string, null: false

      add :input_tokens, :integer
      add :output_tokens, :integer
      add :cache_read_input_tokens, :integer
      add :cache_creation_input_tokens, :integer

      add :duration_ms, :integer, null: false
      add :status, :string, null: false
      add :upstream_status, :integer
      add :idempotency_key, :string

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create index(:inference_usage, [:consumer_type, :consumer_id, :inserted_at])
    create index(:inference_usage, [:inserted_at])

    create unique_index(
             :inference_usage,
             [:consumer_type, :consumer_id, :idempotency_key],
             where: "idempotency_key IS NOT NULL",
             name: :inference_usage_idempotency_unique
           )

    create table(:inference_pricing) do
      add :provider, :string, null: false
      add :model, :string, null: false
      add :valid_from, :date, null: false

      add :input_cents_per_million, :integer, null: false
      add :output_cents_per_million, :integer
      add :cache_read_cents_per_million, :integer
      add :cache_write_cents_per_million, :integer
      add :embedding_cents_per_million, :integer

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:inference_pricing, [:provider, :model, :valid_from])
  end
end
