defmodule GBrain.Inference.Usage do
  @moduledoc """
  One row per provider call. Records the tenant (`harness_id`), the
  call shape (`provider`/`model`/`endpoint`/`tokens`), and who paid
  (`paid_by_org_id` — NULL means the env system key paid, populated
  means that org's customer-key paid).

  Attribution is stamped at write time and never updated. So adding,
  rotating, or revoking a customer key after-the-fact doesn't shift the
  classification of past calls.

  ## Cost stamping

  `cost_cents` is the cents paid for this single call, computed from
  `Inference.Pricing` against the response's token counts and stamped
  here at write time. Stamping at write time (rather than recomputing
  via `Pricing` on read) is what makes the per-period and per-day
  rollups possible — `allowance_periods.consumed_cents` and
  `inference_daily.cost_cents` are simple SUMs over this column.

  Historical price corrections still work: the token counts on these
  rows don't change, so a backfill that recomputes `cost_cents` from
  updated `Pricing` data is straightforward when needed.

  ## Bucket attribution

  `paid_from` records which credit bucket actually paid for the call —
  `"allowance"`, `"customer_credits"`, or `"platform"` (when the call
  was made on a customer's own provider key under BYOK and the
  customer's provider billed them directly). `allowance_period_id`
  points at the specific `allowance_periods` row the allowance came
  out of (nullable for `"customer_credits"` and `"platform"` rows).

  Both are written in the same transaction as the
  `allowance_periods.consumed_cents` UPDATE and the `inference_daily`
  UPSERT, via `GBrain.Credits.record_inference/_` (Phase 2b).

  See `docs/plans/stripe-metering.md` and `docs/plans/inference-keys.md`.
  """

  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Credits.AllowancePeriod
  alias GBrain.Harnesses.Harness
  alias GBrain.Orgs.Org

  @type t :: %__MODULE__{}

  @statuses ~w(ok upstream_error model_denied shutoff)
  @paid_from_values ~w(allowance customer_credits platform)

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

    # Cost stamped at write time. Nullable for legacy rows; new rows
    # going through the Phase 2b multi-write always carry it.
    field :cost_cents, :integer

    # Which credit bucket paid for this call. NULL for legacy rows.
    field :paid_from, :string

    belongs_to :harness, Harness
    belongs_to :paid_by_org, Org, foreign_key: :paid_by_org_id
    belongs_to :allowance_period, AllowancePeriod

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(harness_id provider model endpoint duration_ms status)a
  @optional ~w(input_tokens output_tokens cache_read_input_tokens cache_creation_input_tokens
               upstream_status idempotency_key paid_by_org_id
               cost_cents paid_from allowance_period_id)a

  def changeset(usage, attrs) do
    usage
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> validate_inclusion(:status, @statuses)
    |> validate_inclusion(:paid_from, @paid_from_values)
    |> validate_number(:cost_cents, greater_than_or_equal_to: 0)
    |> foreign_key_constraint(:harness_id)
    |> foreign_key_constraint(:paid_by_org_id)
    |> foreign_key_constraint(:allowance_period_id)
  end

  def statuses, do: @statuses
  def paid_from_values, do: @paid_from_values
end
