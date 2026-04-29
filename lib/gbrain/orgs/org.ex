defmodule GBrain.Orgs.Org do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "orgs" do
    field :name, :string
    field :auto_join_domain, :string
    field :invite_token, :string
    field :invite_token_expires_at, :utc_datetime_usec

    belongs_to :payor_user, GBrain.Accounts.User, foreign_key: :payor_user_id
    has_many :memberships, GBrain.Orgs.Membership
    has_many :join_requests, GBrain.Orgs.JoinRequest

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:name, :payor_user_id, :auto_join_domain])
    |> validate_required([:name])
    |> foreign_key_constraint(:payor_user_id)
    |> unique_constraint(:auto_join_domain, name: :orgs_auto_join_domain_idx)
  end

  def update_changeset(%__MODULE__{} = org, attrs) do
    org
    |> cast(attrs, [:name, :payor_user_id, :auto_join_domain])
    |> validate_required([:name])
    |> foreign_key_constraint(:payor_user_id)
    |> unique_constraint(:auto_join_domain, name: :orgs_auto_join_domain_idx)
  end

  def invite_token_changeset(%__MODULE__{} = org, attrs) do
    org
    |> cast(attrs, [:invite_token, :invite_token_expires_at])
    |> unique_constraint(:invite_token, name: :orgs_invite_token_idx)
  end
end
