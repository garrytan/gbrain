defmodule GBrain.Promos.PromoLink do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "promo_links" do
    field :token, :string
    field :label, :string
    # Slug from `priv/plans/<plan_id>/plan.md` — promo redeemers get
    # entitled to this plan. For trial / hackathon distribution the
    # plan is typically `bring-your-own-key`, but any plan slug works.
    field :plan_id, :string
    field :trial_days, :integer

    field :redeemed_at, :utc_datetime_usec

    belongs_to :redeemed_by,
               GBrain.Accounts.User,
               foreign_key: :redeemed_by_user_id

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:token, :label, :plan_id, :trial_days])
    |> validate_required([:token, :plan_id, :trial_days])
    |> validate_number(:trial_days, greater_than: 0, less_than_or_equal_to: 365)
    |> validate_length(:label, max: 120)
    |> unique_constraint(:token)
  end
end
