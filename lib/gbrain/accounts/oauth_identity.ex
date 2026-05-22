defmodule GBrain.Accounts.OAuthIdentity do
  use Ecto.Schema
  import Ecto.Changeset

  schema "oauth_identities" do
    field :provider, :string
    field :sub, :string
    field :email, :string
    field :uid, :string

    field :access_token, GBrain.Encrypted.Binary
    field :refresh_token, GBrain.Encrypted.Binary
    field :token_expires_at, :utc_datetime_usec

    belongs_to :user, GBrain.Accounts.User

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(identity, attrs) do
    identity
    |> cast(attrs, [
      :provider,
      :sub,
      :email,
      :access_token,
      :refresh_token,
      :token_expires_at,
      :user_id
    ])
    |> validate_required([:provider, :sub, :user_id])
    |> unique_constraint([:provider, :sub])
    |> unique_constraint([:user_id, :provider])
  end
end
