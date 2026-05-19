defmodule GBrain.Inference.Daily do
  @moduledoc """
  Per-day, per-entitlement rollup of `inference_usage.cost_cents`.
  One row per (date, entitlement_id), atomically upserted on each
  inference call (`ON CONFLICT (date, entitlement_id) DO UPDATE SET
  cost_cents = cost_cents + EXCLUDED.cost_cents, call_count = call_count + 1`).

  The granularity here is `date`, not "current period," because daily
  is the universal unit. It naturally rolls up into:

  - Any billing-cycle length (30 / 90 / 180 / 360 days) via
    `WHERE allowance_period_id = ?`.
  - Revenue recognition (which amortizes daily, not by billing cycle).
  - Customer-facing usage charts.

  `allowance_period_id` is nullable for rows that pre-date the
  period-mint flow; new rows always carry it.

  See `docs/plans/stripe-metering.md`.
  """
  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Credits.AllowancePeriod
  alias GBrain.Harnesses.Entitlement

  @type t :: %__MODULE__{}

  schema "inference_daily" do
    field :date, :date
    field :cost_cents, :integer, default: 0
    field :call_count, :integer, default: 0

    belongs_to :entitlement, Entitlement
    belongs_to :allowance_period, AllowancePeriod

    timestamps(type: :utc_datetime_usec)
  end

  @required ~w(date entitlement_id cost_cents call_count)a
  @optional ~w(allowance_period_id)a

  def changeset(daily, attrs) do
    daily
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> validate_number(:cost_cents, greater_than_or_equal_to: 0)
    |> validate_number(:call_count, greater_than_or_equal_to: 0)
    |> unique_constraint([:date, :entitlement_id])
    |> foreign_key_constraint(:entitlement_id)
    |> foreign_key_constraint(:allowance_period_id)
  end
end
