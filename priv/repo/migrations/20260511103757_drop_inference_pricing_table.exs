defmodule GBrain.Repo.Migrations.DropInferencePricingTable do
  @moduledoc """
  Replaces the data-driven `inference_pricing` table with hardcoded
  rates in `GBrain.Inference.Pricing`. Providers don't return cost in
  their responses — we have to know the rates either way, and a
  runtime table just gives us a deploy-time footgun ("forgot to seed
  prices → caps don't fire"). PR cadence (~2-3 times/year) is the
  right shape for price updates.

  Reversible: re-creating the table is straightforward; data wasn't
  load-bearing because we never seeded it.
  """
  use Ecto.Migration

  def up do
    drop table(:inference_pricing)
  end

  def down do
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
