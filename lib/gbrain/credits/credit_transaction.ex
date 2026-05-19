defmodule GBrain.Credits.CreditTransaction do
  @moduledoc """
  Org-level ledger for **deposits and refunds only** of customer
  credits. Inference consumption is recorded on `inference_usage` rows
  (with `paid_from = 'customer_credits'`), never duplicated here.

  Every row carries an `idempotency_key` with a unique constraint —
  prevents Stripe webhook redeliveries from double-depositing and
  prevents two concurrent auto-recharge attempts from both succeeding.

  Kind vocabulary:

  - `:purchased` — customer bought a credit pack via Stripe Checkout.
  - `:auto_recharged` — off-session pack purchase fired when balance
    crossed the auto-recharge threshold.
  - `:refunded` — Stripe refunded a charge; amount_cents is negative.
  - `:admin_grant` — operator added credits via `mix gbrain.billing.grant`
    or the ministry UI.

  See `docs/plans/stripe-metering.md`.
  """
  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Orgs.Org

  @type t :: %__MODULE__{}

  @kinds ~w(purchased auto_recharged refunded admin_grant)
  @sources ~w(stripe_checkout stripe_off_session stripe_refund ministry)

  schema "credit_transactions" do
    field :kind, :string
    field :amount_cents, :integer
    field :source, :string
    field :stripe_payment_intent_id, :string
    field :stripe_charge_id, :string
    field :idempotency_key, :string
    field :metadata, :map, default: %{}

    belongs_to :org, Org

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(org_id kind amount_cents source idempotency_key)a
  @optional ~w(stripe_payment_intent_id stripe_charge_id metadata)a

  def changeset(transaction, attrs) do
    transaction
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> validate_inclusion(:kind, @kinds)
    |> validate_inclusion(:source, @sources)
    |> unique_constraint(:idempotency_key)
    |> foreign_key_constraint(:org_id)
  end

  def kinds, do: @kinds
  def sources, do: @sources
end
