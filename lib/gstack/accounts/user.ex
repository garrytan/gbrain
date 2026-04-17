defmodule GStack.Accounts.User do
  use Ecto.Schema
  import Ecto.Changeset

  schema "users" do
    field :email, :string
    field :name, :string
    field :picture, :string

    has_many :oauth_identities, GStack.Accounts.OAuthIdentity

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(user, attrs) do
    user
    |> cast(attrs, [:email, :name, :picture])
    |> validate_required([:email])
    |> unique_constraint(:email)
  end
end
