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

  `:name` is required at this layer because every code path that
  writes through profile_changeset (the workspace account form and
  the /welcome onboarding step) needs the user to end up with a
  name. Inserting a nameless user happens via `User.changeset/2`
  (the email-link path); that's the only place a missing name is
  legitimate, and `/welcome` is responsible for filling it.
  """
  def profile_changeset(user, attrs) do
    user
    |> cast(attrs, [:name])
    |> update_change(:name, &trim_or_nil/1)
    |> validate_required([:name])
    |> validate_length(:name, max: 80)
  end

  defp trim_or_nil(nil), do: nil

  defp trim_or_nil(s) when is_binary(s) do
    case String.trim(s) do
      "" -> nil
      trimmed -> trimmed
    end
  end
end
