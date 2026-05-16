defmodule GBrain.Harnesses.Entitlement do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "harness_entitlements" do
    field :stripe_subscription_id, :string

    field :inference_shutoff_at, :utc_datetime_usec
    field :inference_shutoff_reason, :string

    # Per-harness inference spend cap (cents/month), stamped from the
    # plan's frontmatter (`priv/plans/<id>/plan.md` →
    # `inference.threshold_cents`) at checkout-success. Nullable for
    # legacy rows; readers fall back to the system-wide floor at
    # `:gbrain, :inference, :max_threshold_cents`.
    field :threshold_cents, :integer

    belongs_to :harness, GBrain.Harnesses.Harness

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:harness_id, :stripe_subscription_id, :threshold_cents])
    |> validate_required([:harness_id])
    |> unique_constraint(:harness_id)
    |> unique_constraint(:stripe_subscription_id)
    |> foreign_key_constraint(:harness_id)
  end

  def update_changeset(%__MODULE__{} = entitlement, attrs) do
    entitlement
    |> cast(attrs, [:stripe_subscription_id, :threshold_cents])
    |> unique_constraint(:stripe_subscription_id)
  end
end
