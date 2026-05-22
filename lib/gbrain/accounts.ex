defmodule GBrain.Accounts do
  @moduledoc """
  User accounts, OAuth identities, and setup sessions.

  Users are created implicitly via OAuth — there's no signup form. One user
  can have many OAuth identities per provider (e.g., two Gmails linked to
  one account). Identity key is the provider's stable `sub` claim.

  ```
  OAuth callback routes
  ─────────────────────
  not signed in       → sign_in_with_oauth/3
                          ├─ match by (provider, sub)   → update tokens, return user
                          ├─ match user by email        → attach new identity to user
                          └─ else                       → create user + identity

  signed in + link    → link_oauth_identity/4
                          ├─ (provider, sub) on another user → {:error, :already_linked}
                          ├─ (provider, sub) on same user    → update tokens (idempotent)
                          └─ else                             → attach identity to current user

  signed in, re-auth  → link_oauth_identity/4 with current user (D1=B behavior)
  ```
  """

  import Ecto.Query
  alias GBrain.Repo
  alias GBrain.Accounts.{Session, User, OAuthIdentity, SetupSession}
  alias GBrain.OAuth.Google

  @type profile :: Google.profile()

  # ── Users ───────────────────────────────────────────────────────

  @doc "Find a user by id."
  def get_user(id), do: Repo.get(User, id)

  @doc "Find a user by email."
  def get_user_by_email(email), do: Repo.get_by(User, email: email)

  @doc "All users, oldest first. Used by the dev console + cmd+K user-switcher."
  def list_users, do: Repo.all(from u in User, order_by: [asc: u.id])

  @doc """
  Update a user's editable profile fields (currently just :name).
  The user themselves is the only one who can call this for their
  own row — call sites pass `socket.assigns[:current_user]` directly.
  """
  @spec update_profile(User.t(), map()) :: {:ok, User.t()} | {:error, Ecto.Changeset.t()}
  def update_profile(%User{} = user, attrs) do
    user
    |> User.profile_changeset(attrs)
    |> Repo.update()
  end

  @doc """
  Dev-only: find a user by email or create one with that email + a name derived
  from the local-part. Never called in prod — the dev controller gates on
  `:dev_routes` (compile-time) plus `GBrainWeb.DevOnly.ensure!/0` (runtime).
  """
  def find_or_create_user_by_email!(email) when is_binary(email) and email != "" do
    get_user_by_email(email) ||
      insert_user!(email, email |> String.split("@") |> List.first() |> String.capitalize(), nil)
  end

  # ── Sign-in / Link ──────────────────────────────────────────────

  @doc """
  Sign-in path. Not logged in → find or create a user and identity.

  Identity lookup order:
    1. Match by (provider, sub) — existing identity. Update tokens, return its user.
    2. Match user by email — attach a new identity to that user.
    3. Otherwise create user + identity.

  Refuses any profile whose `email_verified` claim isn't `true` — we never
  want to attach an unverified email to a user account because the rest of
  the product trusts `users.email` as a routable, contactable address.
  This is a belt-and-suspenders check; the OAuth controller also gates on
  this, but enforcing here protects every entry point.

  Returns `{:ok, user}` or `{:error, :email_not_verified | changeset}`.
  """
  @spec sign_in_with_oauth(atom(), profile(), map()) ::
          {:ok, User.t()} | {:error, :email_not_verified | Ecto.Changeset.t()}
  def sign_in_with_oauth(provider, profile, tokens) do
    with :ok <- ensure_verified_email(profile) do
      %{sub: sub, email: email} = profile

      Repo.transaction(fn ->
        case get_identity_by_sub(provider, sub) do
          nil ->
            user =
              case get_user_by_email(email) do
                nil -> insert_user!(email, profile[:name], profile[:picture])
                existing -> existing
              end

            upsert_identity!(user, provider, profile, tokens)
            user

          identity ->
            refresh_identity_tokens!(identity, profile, tokens)
            Repo.get!(User, identity.user_id)
        end
      end)
    end
  end

  @doc """
  Link path. Already signed in → attach (or refresh) an identity on the current user.

  Refuses to move identities between users: if the (provider, sub) pair is already
  linked to a different user, returns `{:error, :already_linked}`.

  Also refuses unverified emails (see `sign_in_with_oauth/3` for the same
  rationale).

  Returns `{:ok, identity}` or `{:error, :already_linked | :email_not_verified | changeset}`.
  """
  @spec link_oauth_identity(User.t(), atom(), profile(), map()) ::
          {:ok, OAuthIdentity.t()}
          | {:error, :already_linked | :email_not_verified | Ecto.Changeset.t()}
  def link_oauth_identity(%User{id: user_id} = user, provider, profile, tokens) do
    with :ok <- ensure_verified_email(profile) do
      %{sub: sub} = profile

      # Race fix: concurrent links of the same (provider, sub) by two users
      # would both see nil from get_identity_by_sub, both run upsert, and the
      # loser would get back a row owned by the winner's user_id (because
      # the ON CONFLICT replace list excludes :user_id). We close the window
      # by verifying ownership post-upsert inside a transaction.
      Repo.transaction(fn ->
        case get_identity_by_sub(provider, sub) do
          nil ->
            identity = upsert_identity!(user, provider, profile, tokens)

            if identity.user_id == user_id do
              identity
            else
              Repo.rollback(:already_linked)
            end

          %OAuthIdentity{user_id: ^user_id} = identity ->
            refresh_identity_tokens!(identity, profile, tokens)

          %OAuthIdentity{} ->
            Repo.rollback(:already_linked)
        end
      end)
    end
  end

  defp ensure_verified_email(%{email_verified: true, email: e}) when is_binary(e) and e != "",
    do: :ok

  defp ensure_verified_email(_), do: {:error, :email_not_verified}

  @doc """
  Sign-in path for the email magic-link flow. The click is itself
  proof of email control, so no OAuth identity row is written — we
  just find-or-create on `users.email`.

  New users land with `name: nil`. The post-sign-in dispatcher
  (`GBrainWeb.Auth.PostSignIn`) routes nameless users to `/welcome`
  to collect it before continuing.

  Returns `{:ok, user}` or `{:error, changeset}`.
  """
  @spec sign_in_with_verified_email(String.t()) ::
          {:ok, User.t()} | {:error, Ecto.Changeset.t()}
  def sign_in_with_verified_email(email) when is_binary(email) and email != "" do
    normalized = email |> String.trim() |> String.downcase()

    case get_user_by_email(normalized) do
      %User{} = user ->
        {:ok, user}

      nil ->
        # Race: two concurrent claims for a brand-new email both see
        # nil from get_user_by_email and both try to insert. The
        # unique index on users.email makes the loser raise a
        # changeset error. Catch it and re-fetch — the winner created
        # the row.
        %User{}
        |> User.changeset(%{email: normalized})
        |> Repo.insert()
        |> case do
          {:ok, user} ->
            {:ok, user}

          {:error, changeset} ->
            if Keyword.has_key?(changeset.errors, :email) do
              case get_user_by_email(normalized) do
                %User{} = user -> {:ok, user}
                nil -> {:error, changeset}
              end
            else
              {:error, changeset}
            end
        end
    end
  end

  # ── OAuth Identities ──────────────────────────────────────────

  @doc "Set of provider atoms the user has any identity for."
  def connected_providers(user_id) do
    OAuthIdentity
    |> where(user_id: ^user_id)
    |> select([o], o.provider)
    |> distinct(true)
    |> Repo.all()
    |> Enum.map(&String.to_existing_atom/1)
    |> MapSet.new()
  end

  @doc """
  List all OAuth identities for a user (optionally filtered by provider).

  Ordered by insertion so the first-linked identity is the natural "primary."
  """
  @spec list_oauth_identities(integer(), atom() | nil) :: [OAuthIdentity.t()]
  def list_oauth_identities(user_id, provider \\ nil) do
    query =
      OAuthIdentity
      |> where(user_id: ^user_id)
      |> order_by(asc: :inserted_at)

    query =
      case provider do
        nil -> query
        p -> where(query, [o], o.provider == ^to_string(p))
      end

    Repo.all(query)
  end

  @doc "Fetch a single OAuth identity for a user by identity id."
  @spec get_oauth_identity!(integer(), integer()) :: OAuthIdentity.t()
  def get_oauth_identity!(user_id, identity_id) do
    Repo.get_by!(OAuthIdentity, id: identity_id, user_id: user_id)
  end

  @doc """
  Get the OAuth identity for a user + provider + specific account email.

  Used by the hosted token-mint endpoint to look up *which* Google refresh
  token to exchange when a tenant asks for a token for a specific account.
  """
  @spec get_oauth_identity(integer(), atom(), String.t()) :: OAuthIdentity.t() | nil
  def get_oauth_identity(user_id, provider, email) do
    Repo.get_by(OAuthIdentity,
      user_id: user_id,
      provider: to_string(provider),
      email: email
    )
  end

  @doc """
  Remove an OAuth identity. Refuses if it would leave the user with zero
  identities — they'd have no way to sign back in.

  Returns `{:ok, identity}` or `{:error, :last_identity}`.
  """
  @spec remove_oauth_identity(integer(), integer()) ::
          {:ok, OAuthIdentity.t()} | {:error, :last_identity}
  def remove_oauth_identity(user_id, identity_id) do
    # Race fix: count-then-delete TOCTOU. Two concurrent disconnects on a
    # 2-identity user could both see count=2 and both delete, leaving the
    # user with zero identities. We lock the user's identity rows in a
    # transaction so the count is guaranteed stable across the delete.
    result =
      Repo.transaction(fn ->
        # Lock all of this user's identity rows for the duration of the
        # transaction. Postgres doesn't allow FOR UPDATE with aggregates,
        # so we SELECT the ids (locking them) and count in Elixir.
        locked =
          OAuthIdentity
          |> where(user_id: ^user_id)
          |> select([o], o.id)
          |> lock("FOR UPDATE")
          |> Repo.all()

        identity = get_oauth_identity!(user_id, identity_id)

        if length(locked) <= 1 do
          Repo.rollback(:last_identity)
        else
          Repo.delete!(identity)
        end
      end)

    case result do
      {:ok, identity} -> {:ok, identity}
      {:error, :last_identity} -> {:error, :last_identity}
    end
  end

  # ── Private ───────────────────────────────────────────────────

  defp get_identity_by_sub(provider, sub) do
    Repo.get_by(OAuthIdentity, provider: to_string(provider), sub: sub)
  end

  defp insert_user!(email, name, picture) do
    %User{}
    |> User.changeset(%{email: email, name: name, picture: picture})
    |> Repo.insert!()
  end

  defp upsert_identity!(user, provider, profile, tokens) do
    attrs = %{
      provider: to_string(provider),
      user_id: user.id,
      sub: profile.sub,
      email: profile.email,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_expires_at: token_expiry(tokens[:expires_in])
    }

    %OAuthIdentity{}
    |> OAuthIdentity.changeset(attrs)
    |> Repo.insert!(
      on_conflict:
        {:replace, [:email, :access_token, :refresh_token, :token_expires_at, :updated_at]},
      conflict_target: [:provider, :sub]
    )
  end

  defp refresh_identity_tokens!(identity, profile, tokens) do
    identity
    |> OAuthIdentity.changeset(%{
      email: profile.email,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_expires_at: token_expiry(tokens[:expires_in])
    })
    |> Repo.update!()
  end

  defp token_expiry(nil), do: nil

  defp token_expiry(seconds) when is_integer(seconds) do
    DateTime.utc_now() |> DateTime.add(seconds, :second) |> DateTime.truncate(:microsecond)
  end

  # ── Sessions ──────────────────────────────────────────────────
  #
  # Sessions back the device → user binding (see docs/identity-model.md).
  # The cookie carries session ids; rows here carry the user pointer +
  # revocation + per-session audit. A user has many sessions (one per
  # device they're signed in on).

  @doc """
  Create a new session for `user`. Options:

    * `:user_agent` — captured at sign-in (string)
    * `:ip`         — captured at sign-in (string)

  The returned session's `:id` is what the cookie carries.
  """
  @spec create_session(User.t(), keyword()) ::
          {:ok, Session.t()} | {:error, Ecto.Changeset.t()}
  def create_session(%User{id: user_id}, opts \\ []) do
    %{
      user_id: user_id,
      user_agent: Keyword.get(opts, :user_agent),
      ip: Keyword.get(opts, :ip)
    }
    |> Session.create_changeset()
    |> Repo.insert()
  end

  @doc """
  Fetch a still-alive session by id. Returns `nil` for missing or
  revoked sessions — the session-resolving plug treats both as
  "sign-in expired."
  """
  @spec get_active_session(integer() | String.t() | nil) :: Session.t() | nil
  def get_active_session(nil), do: nil

  def get_active_session(id) do
    case Repo.get(Session, id) do
      %Session{revoked_at: nil} = session -> session
      _ -> nil
    end
  end

  @doc """
  List a user's active sessions, newest first. Backs the "your active
  sessions" view on the account page.
  """
  @spec list_sessions_for_user(User.t()) :: [Session.t()]
  def list_sessions_for_user(%User{id: user_id}) do
    from(s in Session,
      where: s.user_id == ^user_id and is_nil(s.revoked_at),
      order_by: [desc: s.last_seen_at, desc: s.id]
    )
    |> Repo.all()
  end

  @doc """
  Hydrate a list of session ids (from the device cookie's `:sessions`
  field) into `{session, user}` pairs for every id that's still alive.
  Revoked or missing rows are filtered out. Preserves the input
  ordering — the cookie owns the ordering, this just looks up rows.

  Used by the workspace switcher to render every user the browser is
  signed in as.
  """
  @spec list_sessions_with_users([integer()]) :: [{Session.t(), User.t()}]
  def list_sessions_with_users([]), do: []

  def list_sessions_with_users(ids) when is_list(ids) do
    rows =
      from(s in Session,
        where: s.id in ^ids and is_nil(s.revoked_at),
        join: u in User,
        on: u.id == s.user_id,
        select: {s, u}
      )
      |> Repo.all()
      |> Map.new(fn {%Session{id: id} = s, %User{} = u} -> {id, {s, u}} end)

    for id <- ids, Map.has_key?(rows, id), do: Map.fetch!(rows, id)
  end

  @doc """
  Revoke one session by id. No-op if missing or already revoked.
  """
  @spec revoke_session(integer() | String.t()) :: :ok
  def revoke_session(id) do
    from(s in Session, where: s.id == ^id and is_nil(s.revoked_at))
    |> Repo.update_all(set: [revoked_at: DateTime.utc_now()])

    :ok
  end

  @doc """
  Revoke every session for `user` — "sign out of this account on every
  device." Returns the number of sessions revoked.
  """
  @spec revoke_all_sessions_for_user(User.t()) :: integer()
  def revoke_all_sessions_for_user(%User{id: user_id}) do
    {count, _} =
      from(s in Session,
        where: s.user_id == ^user_id and is_nil(s.revoked_at)
      )
      |> Repo.update_all(set: [revoked_at: DateTime.utc_now()])

    count
  end

  @doc """
  Bump `last_seen_at` on a session, but only if it's been more than
  `@touch_interval_seconds` since the last bump. Avoids a write per
  request; aim is "best-effort last-active timestamp," not exact.
  """
  @touch_interval_seconds 60
  @spec touch_session(Session.t()) :: :ok
  def touch_session(%Session{} = session) do
    now = DateTime.utc_now()
    threshold = DateTime.add(now, -@touch_interval_seconds, :second)

    case session.last_seen_at do
      %DateTime{} = last ->
        if DateTime.compare(last, threshold) == :gt do
          :ok
        else
          bump_last_seen(session.id, now)
        end

      _ ->
        bump_last_seen(session.id, now)
    end
  end

  defp bump_last_seen(session_id, now) do
    from(s in Session, where: s.id == ^session_id)
    |> Repo.update_all(set: [last_seen_at: now])

    :ok
  end

  # ── Setup Sessions ────────────────────────────────────────────

  @doc "Find or create a setup session for a user + ability."
  def find_or_create_setup_session(user_id, ability_id) do
    case Repo.get_by(SetupSession,
           user_id: user_id,
           ability_id: ability_id,
           status: "in_progress"
         ) do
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
