defmodule GBrainWeb.Plugs.ResolveSession do
  @moduledoc """
  Reads the cookie's `:session` field, validates it against the
  `sessions` table, and assigns `:current_user`. See
  `docs/identity-model.md` for the model.

  The cookie's session list is the source of truth for "what accounts
  are signed in on this device":

      %{ sessions: [id_a, id_b, id_c], session: id_b }

  This plug resolves `:session` (the active one). If the id is missing,
  unknown, or revoked, `:current_user` is `nil` and the resolving cookie
  state is cleaned up so the next request doesn't keep retrying the
  same stale id.

  Bumps `last_seen_at` on the session row, throttled to at most one
  write per minute per session.
  """

  @behaviour Plug

  import Plug.Conn

  alias GBrain.Accounts
  alias GBrain.Accounts.Session

  @impl Plug
  def init(opts), do: opts

  @impl Plug
  def call(conn, _opts) do
    conn = fetch_session(conn)
    active_id = get_session(conn, :session)

    case Accounts.get_active_session(active_id) do
      %Session{} = session ->
        _ = Accounts.touch_session(session)

        user = Accounts.get_user(session.user_id)

        conn
        |> assign(:current_session, session)
        |> assign(:current_user, user)

      nil ->
        # Either no active id, or the id pointed at a missing/revoked
        # row. Clean up so the next request starts fresh.
        conn
        |> assign(:current_session, nil)
        |> assign(:current_user, nil)
        |> drop_stale_active(active_id)
    end
  end

  defp drop_stale_active(conn, nil), do: conn

  defp drop_stale_active(conn, stale_id) do
    sessions = get_session(conn, :sessions) || []
    remaining = Enum.reject(sessions, &(&1 == stale_id))

    conn
    |> put_session(:sessions, remaining)
    |> delete_session(:session)
  end
end
