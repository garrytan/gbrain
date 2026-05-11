defmodule GBrain.Inference.Usage do
  @moduledoc """
  One row per provider call, across both consumer kinds (Memory or
  Harness). The `(consumer_type, consumer_id)` pair tags the
  consumer; provider/model/endpoint identify the call shape.

  `cost_cents` is intentionally absent — costs are computed on read
  by joining `inference_pricing` (see `GBrain.Inference.spend_cents/2`).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @consumer_types ~w(memory harness)
  @statuses ~w(ok upstream_error capped model_denied shutoff)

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

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(consumer_type consumer_id provider model endpoint duration_ms status)a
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
