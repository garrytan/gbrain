defmodule GBrainWeb.Auth.SessionCookie do
  @moduledoc """
  The cookie ↔ DB session-row contract for browser auth.

  The device cookie carries two fields:

    * `:sessions` — list of session ids the browser is signed in as
    * `:session`  — the currently-active session id (must be a member of
      the list above)

  Every signed-in user on the device has one row in `sessions` and one
  entry in the cookie. Switching users is a cookie-only operation
  (re-point `:session` to a different id from the list). Signing out a
  single user removes that id from the cookie and revokes the row.
  Signing out everywhere drops the cookie and revokes every row in the
  list.

  This module is the single place that knows how to translate between
  cookie state and `GBrain.Accounts.Session` rows. Plugs and controllers
  call into here rather than reading `:session` / `:sessions` directly.

  See `docs/identity-model.md` for the model + rationale.
  """

  import Plug.Conn

  alias GBrain.Accounts
  alias GBrain.Accounts.{Session, User}

  @doc """
  Sign `user` in on the current device. Creates a `sessions` row,
  appends its id to the cookie's `:sessions` list, and sets it as the
  active session.

  Captures `user_agent` and remote IP from the conn so the "your
  devices" view can show meaningful entries.
  """
  @spec sign_in(Plug.Conn.t(), User.t()) :: Plug.Conn.t()
  def sign_in(conn, %User{} = user) do
    {:ok, %Session{id: id}} =
      Accounts.create_session(user,
        user_agent: get_req_header(conn, "user-agent") |> List.first(),
        signed_in_from_ip: remote_ip(conn)
      )

    sessions = list(conn) ++ [id]

    conn
    |> put_session(:sessions, Enum.uniq(sessions))
    |> put_session(:session, id)
  end

  @doc """
  Set `session_id` as the active session on this device. Validates
  that it's already in the cookie's `:sessions` list and that the row
  is still alive — otherwise leaves the cookie alone.

  Used by the switcher: clicking a workspace flips which row drives
  `:current_user` without any OAuth round-trip.
  """
  @spec set_active(Plug.Conn.t(), integer() | String.t()) :: Plug.Conn.t()
  def set_active(conn, session_id) do
    id = normalize_id(session_id)
    sessions = list(conn)

    cond do
      id == nil ->
        conn

      id not in sessions ->
        conn

      Accounts.get_active_session(id) == nil ->
        # Row was revoked elsewhere; prune from the cookie.
        put_session(conn, :sessions, Enum.reject(sessions, &(&1 == id)))

      true ->
        put_session(conn, :session, id)
    end
  end

  @doc """
  Sign out the active session on this device. Revokes the row, removes
  its id from `:sessions`, and promotes another id to active if any
  remain. If nothing remains, drops the cookie entirely.
  """
  @spec sign_out_active(Plug.Conn.t()) :: Plug.Conn.t()
  def sign_out_active(conn) do
    case get_session(conn, :session) do
      nil ->
        configure_session(conn, drop: true)

      id ->
        _ = Accounts.revoke_session(id)
        remaining = list(conn) |> Enum.reject(&(&1 == id))
        promote(conn, remaining)
    end
  end

  @doc """
  Sign out one specific session id on this device. No-op if the id
  isn't in the cookie. If it's the active id, promotes another to
  active (or drops the cookie if none remain).
  """
  @spec sign_out(Plug.Conn.t(), integer() | String.t()) :: Plug.Conn.t()
  def sign_out(conn, session_id) do
    id = normalize_id(session_id)
    sessions = list(conn)

    if id in sessions do
      _ = Accounts.revoke_session(id)
      remaining = Enum.reject(sessions, &(&1 == id))

      if get_session(conn, :session) == id do
        promote(conn, remaining)
      else
        put_session(conn, :sessions, remaining)
      end
    else
      conn
    end
  end

  @doc """
  Sign out every session on this device. Revokes each row and drops
  the cookie. Used for `DELETE /session` ("sign out") in V1.
  """
  @spec sign_out_all(Plug.Conn.t()) :: Plug.Conn.t()
  def sign_out_all(conn) do
    for id <- list(conn), do: Accounts.revoke_session(id)
    configure_session(conn, drop: true)
  end

  @doc """
  Resolve the currently-active user on this conn. Returns the user, or
  `nil` if the cookie has no active session or the row is revoked.
  """
  @spec current_user(Plug.Conn.t()) :: User.t() | nil
  def current_user(conn) do
    user_from_session_id(get_session(conn, :session))
  end

  @doc """
  Same as `current_user/1` but reads from a LiveView session map (the
  `session` argument that `on_mount/4` receives). Session-stored keys
  come back as strings in that path.
  """
  @spec user_from_socket_session(map()) :: User.t() | nil
  def user_from_socket_session(session) when is_map(session) do
    user_from_session_id(session["session"] || session[:session])
  end

  def user_from_socket_session(_), do: nil

  @doc """
  The full list of session ids in the cookie. Backs the switcher,
  which needs to show every user the browser is signed in as — not
  just the active one.
  """
  @spec list(Plug.Conn.t()) :: [integer()]
  def list(conn) do
    case get_session(conn, :sessions) do
      list when is_list(list) -> list
      _ -> []
    end
  end

  @doc """
  The active session id from the cookie, or `nil`.
  """
  @spec active_id(Plug.Conn.t()) :: integer() | nil
  def active_id(conn), do: get_session(conn, :session)

  # ── internals ───────────────────────────────────────────────────

  defp user_from_session_id(nil), do: nil

  defp user_from_session_id(id) do
    case Accounts.get_active_session(id) do
      %Session{user_id: user_id} -> Accounts.get_user(user_id)
      nil -> nil
    end
  end

  defp promote(conn, []) do
    configure_session(conn, drop: true)
  end

  defp promote(conn, [next | _] = remaining) do
    conn
    |> put_session(:sessions, remaining)
    |> put_session(:session, next)
  end

  defp normalize_id(nil), do: nil
  defp normalize_id(id) when is_integer(id), do: id

  defp normalize_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} -> n
      _ -> nil
    end
  end

  defp normalize_id(_), do: nil

  defp remote_ip(%Plug.Conn{remote_ip: nil}), do: nil

  defp remote_ip(%Plug.Conn{remote_ip: tuple}) do
    tuple |> :inet.ntoa() |> List.to_string()
  rescue
    _ -> nil
  end
end
