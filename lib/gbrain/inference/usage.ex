defmodule GBrain.Inference.Usage do
  @moduledoc """
  One row per provider call. Records the tenant (`harness_id`), the
  call shape (`provider`/`model`/`endpoint`/`tokens`), and who paid
  (`paid_by_org_id` — NULL means the env system key paid, populated
  means that org's customer-key paid).

  Attribution is stamped at write time and never updated. So adding,
  rotating, or revoking a customer key after-the-fact doesn't shift the
  classification of past calls.

  Dollar cost is computed at read time via `Inference.Pricing` —
  pricing tables change, but the token counts on these rows don't,
  so cost recomputes correctly even if rates move.

  See `docs/plans/inference-keys.md` for the full design.
  """

  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Harnesses.Harness
  alias GBrain.Orgs.Org

  @type t :: %__MODULE__{}

  @statuses ~w(ok upstream_error model_denied shutoff)

  schema "inference_usage" do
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

    belongs_to :harness, Harness
    belongs_to :paid_by_org, Org, foreign_key: :paid_by_org_id

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(harness_id provider model endpoint duration_ms status)a
  @optional ~w(input_tokens output_tokens cache_read_input_tokens cache_creation_input_tokens upstream_status idempotency_key paid_by_org_id)a

  def changeset(usage, attrs) do
    usage
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> validate_inclusion(:status, @statuses)
    |> foreign_key_constraint(:harness_id)
    |> foreign_key_constraint(:paid_by_org_id)
  end

  def statuses, do: @statuses
end
