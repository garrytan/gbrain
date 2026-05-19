defmodule GBrain.Credits.AllowancePeriod do
  @moduledoc """
  One row per (entitlement, billing cycle). The active row — where
  `period_start_at <= now() < period_end_at` — is the hot-path target
  for inference deduction. Rows beyond `period_end_at` are the
  historical record of what was consumed in that cycle.

  `allowance_cents` is **snapshotted at mint time** from the
  entitlement. Admin overrides to the entitlement's allowance only
  affect periods minted afterward; existing periods keep what was
  promised at the time they opened.

  `consumed_cents` is the only mutable column. `Credits.debit/3` does
  an atomic `UPDATE ... WHERE consumed_cents + cost <= allowance_cents`
  so no read-modify-write race can produce a lost update or push the
  bucket negative.

  See `docs/plans/stripe-metering.md`.
  """
  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Harnesses.Entitlement

  @type t :: %__MODULE__{}

  schema "allowance_periods" do
    field :period_start_at, :utc_datetime_usec
    field :period_end_at, :utc_datetime_usec
    field :allowance_cents, :integer
    field :consumed_cents, :integer, default: 0
    field :stripe_invoice_id, :string

    belongs_to :entitlement, Entitlement

    timestamps(type: :utc_datetime_usec)
  end

  @required ~w(entitlement_id period_start_at period_end_at allowance_cents)a
  @optional ~w(consumed_cents stripe_invoice_id)a

  def changeset(period, attrs) do
    period
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> validate_number(:allowance_cents, greater_than_or_equal_to: 0)
    |> validate_number(:consumed_cents, greater_than_or_equal_to: 0)
    |> unique_constraint([:entitlement_id, :period_start_at])
    |> foreign_key_constraint(:entitlement_id)
  end

  @doc "Remaining allowance in this period."
  @spec remaining_cents(t()) :: integer()
  def remaining_cents(%__MODULE__{allowance_cents: a, consumed_cents: c}), do: a - c
end
