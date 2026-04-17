defmodule GStack.Accounts do
  @moduledoc """
  User accounts, OAuth identities, and setup sessions.

  Users are created implicitly via OAuth — there's no signup form.
  The first OAuth provider supplies the email and name. Subsequent
  providers are linked to the same user by email.
  """

  import Ecto.Query
  alias GStack.Repo
  alias GStack.Accounts.{User, OAuthIdentity, SetupSession}

  # ── Users ───────────────────────────────────────────────────────

  @doc "Find a user by id."
  def get_user(id), do: Repo.get(User, id)

  @doc "Find a user by email."
  def get_user_by_email(email), do: Repo.get_by(User, email: email)

  @doc """
  Find or create a user from an OAuth profile, and upsert the OAuth
  identity with fresh tokens.

  Returns `{:ok, user}` or `{:error, changeset}`.
  """
  def find_or_create_from_oauth(provider, %{email: email, name: name, picture: picture}, tokens) do
    Repo.transaction(fn ->
      user =
        case get_user_by_email(email) do
          nil ->
            %User{}
            |> User.changeset(%{email: email, name: name, picture: picture})
            |> Repo.insert!()

          existing ->
            existing
        end

      upsert_oauth_identity!(user, provider, %{
        uid: email,
        email: email,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        token_expires_at: token_expiry(tokens[:expires_in])
      })

      user
    end)
  end

  # ── OAuth Identities ──────────────────────────────────────────

  @doc "All OAuth identities for a user, as a list of provider atoms."
  def connected_providers(user_id) do
    OAuthIdentity
    |> where(user_id: ^user_id)
    |> select([o], o.provider)
    |> Repo.all()
    |> Enum.map(&String.to_existing_atom/1)
    |> MapSet.new()
  end

  @doc "Get the OAuth identity for a user + provider."
  def get_oauth_identity(user_id, provider) do
    Repo.get_by(OAuthIdentity, user_id: user_id, provider: to_string(provider))
  end

  defp upsert_oauth_identity!(user, provider, attrs) do
    attrs = Map.merge(attrs, %{provider: to_string(provider), user_id: user.id})

    %OAuthIdentity{}
    |> OAuthIdentity.changeset(attrs)
    |> Repo.insert!(
      on_conflict: {:replace, [:access_token, :refresh_token, :token_expires_at, :updated_at]},
      conflict_target: [:provider, :uid]
    )
  end

  defp token_expiry(nil), do: nil

  defp token_expiry(seconds) when is_integer(seconds) do
    DateTime.utc_now() |> DateTime.add(seconds, :second) |> DateTime.truncate(:microsecond)
  end

  # ── Setup Sessions ────────────────────────────────────────────

  @doc "Find or create a setup session for a user + ability."
  def find_or_create_setup_session(user_id, ability_id) do
    case Repo.get_by(SetupSession, user_id: user_id, ability_id: ability_id, status: "in_progress") do
      nil ->
        %SetupSession{}
        |> SetupSession.changeset(%{user_id: user_id, ability_id: ability_id})
        |> Repo.insert()

      existing ->
        {:ok, existing}
    end
  end

  @doc "Get the active setup session for a user."
  def get_active_setup_session(user_id) do
    SetupSession
    |> where(user_id: ^user_id, status: "in_progress")
    |> order_by(desc: :updated_at)
    |> limit(1)
    |> Repo.one()
  end
end
