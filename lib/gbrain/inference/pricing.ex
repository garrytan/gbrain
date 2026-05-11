defmodule GBrain.Inference.Pricing do
  @moduledoc """
  Per-provider, per-model pricing in cents per million tokens. Joined
  on read against `inference_usage` so the cost number always reflects
  whatever pricing row is currently in effect. Time-banded via
  `valid_from` (multiple rows per model, most-recent wins) — the
  column is present for future use; v1 only seeds one row per model.

  Seeded via `mix gbrain.inference.pricing.seed`, not in a migration,
  so prices can be updated without a schema change.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "inference_pricing" do
    field :provider, :string
    field :model, :string
    field :valid_from, :date

    field :input_cents_per_million, :integer
    field :output_cents_per_million, :integer
    field :cache_read_cents_per_million, :integer
    field :cache_write_cents_per_million, :integer
    field :embedding_cents_per_million, :integer

    timestamps(type: :utc_datetime_usec)
  end

  @required ~w(provider model valid_from input_cents_per_million)a
  @optional ~w(output_cents_per_million cache_read_cents_per_million cache_write_cents_per_million embedding_cents_per_million)a

  def changeset(pricing, attrs) do
    pricing
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> unique_constraint([:provider, :model, :valid_from],
      name: :inference_pricing_provider_model_valid_from_index
    )
  end
end
