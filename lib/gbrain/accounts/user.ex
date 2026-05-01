defmodule GBrain.Accounts.User do
  use Ecto.Schema
  import Ecto.Changeset

  schema "users" do
    field :email, :string
    field :name, :string
    field :picture, :string

    has_many :oauth_identities, GBrain.Accounts.OAuthIdentity

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(user, attrs) do
    user
    |> cast(attrs, [:email, :name, :picture])
    |> validate_required([:email])
    |> unique_constraint(:email)
  end

  @doc """
  Changeset for the user editing their own profile. Locked to the
  fields they're allowed to change about themselves — email and
  picture come from the OAuth identity, not a self-edit form.
  """
  def profile_changeset(user, attrs) do
    user
    |> cast(attrs, [:name])
    |> validate_length(:name, max: 80)
  end
end
