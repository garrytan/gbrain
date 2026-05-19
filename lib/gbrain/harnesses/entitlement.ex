defmodule GBrain.Harnesses.Entitlement do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "harness_entitlements" do
    field :stripe_subscription_id, :string

    field :inference_shutoff_at, :utc_datetime_usec
    field :inference_shutoff_reason, :string

    # Per-cycle inference allowance (cents), stamped from the plan's
    # frontmatter (`priv/plans/<id>/plan.md` → `inference.allowance_cents`)
    # at checkout-success. Resets each billing cycle. Nullable for legacy
    # rows; readers fall back to the system-wide floor at
    # `:gbrain, :inference, :max_allowance_cents`. Per-entitlement admin
    # overrides write directly here.
    field :allowance_cents, :integer

    # When a comp / trial entitlement is supposed to expire. Set by
    # the promo-link redemption flow and by `mix gbrain.harness.provision
    # TRIAL_DAYS=N`. Nullable for regular paid entitlements.
    field :trial_ends_at, :utc_datetime_usec

    # Plan slug — points at `priv/plans/<plan_id>/plan.md`. Inference
    # semantics (threshold, key source, machine size, etc.) are read
    # from that plan file. Nullable for legacy rows that pre-date
    # this column; readers fall back to the system-wide floor when
    # nil.
    field :plan_id, :string

    belongs_to :harness, GBrain.Harnesses.Harness

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [
      :harness_id,
      :stripe_subscription_id,
      :allowance_cents,
      :trial_ends_at,
      :plan_id
    ])
    |> validate_required([:harness_id])
    |> unique_constraint(:harness_id)
    |> unique_constraint(:stripe_subscription_id)
    |> foreign_key_constraint(:harness_id)
  end

  def update_changeset(%__MODULE__{} = entitlement, attrs) do
    entitlement
    |> cast(attrs, [:stripe_subscription_id, :allowance_cents, :trial_ends_at, :plan_id])
    |> unique_constraint(:stripe_subscription_id)
  end
end
