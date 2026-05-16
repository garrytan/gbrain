defmodule GBrain.Promos.PromoLink do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "promo_links" do
    field :token, :string
    field :label, :string
    field :plan_id, :string
    field :trial_days, :integer
    field :byok, :boolean, default: true

    field :redeemed_at, :utc_datetime_usec

    belongs_to :redeemed_by,
               GBrain.Accounts.User,
               foreign_key: :redeemed_by_user_id

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:token, :label, :plan_id, :trial_days, :byok])
    |> validate_required([:token, :plan_id, :trial_days])
    |> validate_number(:trial_days, greater_than: 0, less_than_or_equal_to: 365)
    |> validate_length(:label, max: 120)
    |> unique_constraint(:token)
  end
end
