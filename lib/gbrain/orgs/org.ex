defmodule GBrain.Orgs.Org do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "orgs" do
    field :name, :string

    belongs_to :payor_user, GBrain.Accounts.User, foreign_key: :payor_user_id
    has_many :memberships, GBrain.Orgs.Membership

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:name, :payor_user_id])
    |> validate_required([:name])
    |> foreign_key_constraint(:payor_user_id)
  end

  def update_changeset(%__MODULE__{} = org, attrs) do
    org
    |> cast(attrs, [:name, :payor_user_id])
    |> validate_required([:name])
    |> foreign_key_constraint(:payor_user_id)
  end
end
