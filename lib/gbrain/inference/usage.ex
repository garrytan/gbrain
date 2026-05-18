defmodule GBrain.Inference.Usage do
  @moduledoc """
  One row per provider call. The `(consumer_type, consumer_id)` pair
  tags the consumer (today: always `harness`); provider/model/endpoint
  identify the call shape.

  Stamped at write time by the proxy:

    * `inference_key_id` — FK to the `inference_keys` row whose
      credential was actually used. Source of truth for who paid.
    * `cost_cents` — COGS for this call (what we paid upstream).
      Always 0 for BYOK rows (customer paid their provider direct).
    * `price_cents` — what we'd charge a customer for this call.
      For now == `cost_cents` (no margin applied); the column exists
      so future markup math is a write-time change, not a backfill.

  See `docs/plans/inference-keys.md` for the full design.
  """

  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Inference.Key

  @type t :: %__MODULE__{}

  @consumer_types ~w(harness)
  @statuses ~w(ok upstream_error model_denied shutoff)

  schema "inference_usage" do
    field :consumer_type, :string
    field :consumer_id, :integer

    field :provider, :string
    field :model, :string
    field :endpoint, :string

    field :input_tokens, :integer
    field :output_tokens, :integer
    field :cache_read_input_tokens, :integer
    field :cache_creation_input_tokens, :integer

    field :duration_ms, :integer
    field :status, :string
    field :upstream_status, :integer
    field :idempotency_key, :string

    field :cost_cents, :integer
    field :price_cents, :integer

    belongs_to :inference_key, Key

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(consumer_type consumer_id provider model endpoint duration_ms status inference_key_id cost_cents price_cents)a
  @optional ~w(input_tokens output_tokens cache_read_input_tokens cache_creation_input_tokens upstream_status idempotency_key)a

  def changeset(usage, attrs) do
    usage
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> validate_inclusion(:consumer_type, @consumer_types)
    |> validate_inclusion(:status, @statuses)
  end

  def consumer_types, do: @consumer_types
  def statuses, do: @statuses
end
