defmodule GBrain.Orgs.Membership do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @roles ~w(admin member)a

  schema "org_memberships" do
    field :role, Ecto.Enum, values: @roles, default: :member

    belongs_to :org, GBrain.Orgs.Org
    belongs_to :user, GBrain.Accounts.User

    timestamps(type: :utc_datetime_usec)
  end

  def roles, do: @roles

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :user_id, :role])
    |> validate_required([:org_id, :user_id])
    |> validate_inclusion(:role, @roles)
    |> unique_constraint([:org_id, :user_id])
    |> foreign_key_constraint(:org_id)
    |> foreign_key_constraint(:user_id)
  end

  def role_changeset(%__MODULE__{} = membership, role) do
    membership
    |> cast(%{role: role}, [:role])
    |> validate_inclusion(:role, @roles)
  end
end
