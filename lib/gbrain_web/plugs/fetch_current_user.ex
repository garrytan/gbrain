defmodule GBrainWeb.Plugs.FetchCurrentUser do
  @moduledoc """
  Resolves the active session from the device cookie and assigns:

    * `:current_user`    — the signed-in user, or `nil`
    * `:current_session` — the `Accounts.Session` row, or `nil`

  The cookie carries `:session` (active session id) and `:sessions`
  (every signed-in id on this device). This plug reads `:session`,
  looks up the row, and resolves the user. Stale active ids (revoked
  row) are dropped from the cookie so the next request starts fresh.

  LiveViews get the same `:current_user` via `LiveHelpers.on_mount/4`.
  """

  import Plug.Conn

  alias GBrain.Accounts
  alias GBrain.Accounts.Session
  alias GBrainWeb.Auth.SessionCookie

  def init(opts), do: opts

  def call(conn, _opts) do
    case Accounts.get_active_session(SessionCookie.active_id(conn)) do
      %Session{} = session ->
        _ = Accounts.touch_session(session)
        user = Accounts.get_user(session.user_id)

        conn
        |> roll_session_cookie()
        |> assign(:current_user, user)
        |> assign(:current_session, session)

      nil ->
        conn
        |> assign(:current_user, nil)
        |> assign(:current_session, nil)
        |> drop_stale_active()
    end
  end

  # Plug.Session only re-emits Set-Cookie when the session payload
  # changed during the request. We need that to happen on every
  # authenticated request so the cookie's Max-Age window keeps
  # sliding forward — otherwise we'd still log the user out 120 days
  # after their *first* sign-in, regardless of activity.
  #
  # Throttled to one cookie write per minute per request: granular
  # enough that "rolling" is true for any human-paced session,
  # coarse enough that bursty LiveView polling doesn't put a
  # Set-Cookie header on every frame.
  defp roll_session_cookie(conn) do
    minute = System.system_time(:second) |> div(60)

    if Plug.Conn.get_session(conn, :_t) == minute do
      conn
    else
      Plug.Conn.put_session(conn, :_t, minute)
    end
  end

  defp drop_stale_active(conn) do
    case SessionCookie.active_id(conn) do
      nil ->
        conn

      stale_id ->
        remaining = SessionCookie.list(conn) |> Enum.reject(&(&1 == stale_id))

        conn
        |> put_session(:sessions, remaining)
        |> delete_session(:session)
    end
  end
end
