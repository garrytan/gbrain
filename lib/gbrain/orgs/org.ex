defmodule GBrain.Orgs.Org do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "orgs" do
    field :name, :string
    field :auto_join_domain, :string
    field :auto_approve_invite_links, :boolean, default: false

    belongs_to :payor_user, GBrain.Accounts.User, foreign_key: :payor_user_id
    has_many :memberships, GBrain.Orgs.Membership
    has_many :join_requests, GBrain.Orgs.JoinRequest
    has_many :invite_links, GBrain.Orgs.InviteLink

    timestamps(type: :utc_datetime_usec)
  end

  @castable [:name, :payor_user_id, :auto_join_domain, :auto_approve_invite_links]

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, @castable)
    |> validate_required([:name])
    |> foreign_key_constraint(:payor_user_id)
    |> unique_constraint(:auto_join_domain, name: :orgs_auto_join_domain_idx)
  end

  def update_changeset(%__MODULE__{} = org, attrs) do
    org
    |> cast(attrs, @castable)
    |> validate_required([:name])
    |> foreign_key_constraint(:payor_user_id)
    |> unique_constraint(:auto_join_domain, name: :orgs_auto_join_domain_idx)
  end
end
