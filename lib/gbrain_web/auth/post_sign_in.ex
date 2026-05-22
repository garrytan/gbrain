defmodule GBrainWeb.Auth.PostSignIn do
  @moduledoc """
  Shared post-authentication dispatch. Every sign-in provider — email
  magic link, Google OAuth, future others — converges here once it has
  produced a verified user. The provider only needs to authenticate;
  this module owns what happens next.

  Flow:

      [ Email | Google | OAuth | future ]
            │
            ▼   provider hands us a verified User
            │
            ▼
       PostSignIn.complete(conn, user, ability:, return_to:)
            │
            ├─ Renew the session cookie (anti-fixation).
            ├─ Create a sessions row + append id to the cookie's
            │   :sessions list, set as :session (the active one).
            ├─ Ensure waitlist + default org (best-effort).
            │
            ▼
        user.name present?
            │
            ├─ yes → redirect to return_to / ability / "/"
            │
            └─ no  → stash destination in :post_onboarding_path,
                     redirect to /welcome (the name-collection step)

  /welcome unstashes the path and completes the redirect after the
  user submits their name.
  """

  import Plug.Conn
  import Phoenix.Controller, only: [redirect: 2]

  use GBrainWeb, :verified_routes

  alias GBrain.Accounts.User
  alias GBrain.Orgs
  alias GBrainWeb.Auth.SessionCookie

  @doc """
  Complete the sign-in for `user` on `conn` and redirect to wherever
  the user was headed. Options:

    * `:ability`   — ability id the user was unlocking (string, "" if none)
    * `:return_to` — explicit return path the caller passed through
  """
  @spec complete(Plug.Conn.t(), User.t(), keyword()) :: Plug.Conn.t()
  def complete(conn, %User{} = user, opts \\ []) do
    ability = Keyword.get(opts, :ability, "") |> to_string()
    return_to = Keyword.get(opts, :return_to)
    destination = destination_path(ability, return_to)

    # Renew rotates the cookie's session id (anti-fixation), then we
    # append a new row to the user's :sessions list and set it as the
    # active :session. After renew, :sessions starts empty unless the
    # browser was already signed in as another user — in which case
    # those ids carry forward and the new id is appended.
    conn =
      conn
      |> configure_session(renew: true)
      |> SessionCookie.sign_in(user)

    ensure_org_and_waitlist(user)

    if needs_name?(user) do
      conn
      |> put_session(:post_onboarding_path, destination)
      |> redirect(to: ~p"/welcome")
    else
      redirect(conn, to: destination)
    end
  end

  @doc "True if `user` is missing a name and should hit /welcome before continuing."
  @spec needs_name?(User.t()) :: boolean()
  def needs_name?(%User{name: name}) do
    is_nil(name) or String.trim(name) == ""
  end

  # Best-effort idempotent setup. A transient failure here shouldn't
  # 500 a successful auth — the next page load self-heals.
  defp ensure_org_and_waitlist(user) do
    _ =
      case GBrain.Waitlist.ensure_entry(user) do
        {:ok, _} -> :ok
        {:error, _} -> :ok
      end

    _ =
      case Orgs.ensure_default_for(user) do
        {:ok, _org} ->
          :ok

        {:error, changeset} ->
          require Logger

          Logger.warning(
            "[post_sign_in] Orgs.ensure_default_for failed user_id=#{user.id}: " <>
              inspect(changeset.errors)
          )
      end

    :ok
  end

  # Precedence: a safe-looking return_to wins, then ability flow,
  # then root.
  #
  # Defense in depth: we don't trust upstream callers to have already
  # sanitized return_to. `//evil.com` parses as a path (starts with
  # `/`) but is actually a protocol-relative URL — browsers happily
  # follow it across origins. Likewise anything containing `:` could
  # be a `javascript:` scheme or smuggle protocol info. Both shapes
  # are dropped at this boundary; the caller is welcome to filter
  # earlier but doesn't have to.
  defp destination_path(_ability, "//" <> _), do: ~p"/"

  defp destination_path(_ability, "/" <> _ = return_to) do
    if String.contains?(return_to, ":"), do: ~p"/", else: return_to
  end

  # Abilities aren't routed publicly today; any `ability` carried in
  # from the OAuth flow is ignored and the user is sent to the
  # default destination.
  defp destination_path(_ability, _), do: ~p"/"
end
