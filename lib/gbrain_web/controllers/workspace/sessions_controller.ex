defmodule GBrainWeb.Workspace.SessionsController do
  @moduledoc """
  Per-user session-row management for `/workspace/account/sessions/*`.

  Two destructive actions:

    * `DELETE /workspace/account/sessions/:id` — sign out one row
      from this device's cookie. Revokes the DB row, removes the id
      from the cookie's `:sessions` list, promotes the next id to
      active if this was the active one.
    * `POST   /workspace/account/sessions/sign-out-everywhere` —
      revoke every session for the current user across all devices
      and drop this device's cookie.

  Both actions require the `:id` belongs to the current user. A
  malicious cookie can only carry session ids the browser was already
  issued (the cookie is encrypted), but we still check ownership in
  the DB to defend against any future scenario where the cookie's
  contents leak.
  """

  use GBrainWeb, :controller

  alias GBrain.Accounts
  alias GBrain.Accounts.Session
  alias GBrainWeb.Auth.SessionCookie

  def confirm_sign_out_everywhere(conn, _params) do
    case conn.assigns[:current_user] do
      nil ->
        redirect(conn, to: ~p"/sign-in")

      user ->
        active_count = user |> Accounts.list_sessions_for_user() |> length()

        render(conn, :confirm_sign_out_everywhere,
          layout: false,
          user: user,
          active_count: active_count
        )
    end
  end

  def delete(conn, %{"id" => id}) do
    case current_user(conn) do
      nil ->
        redirect(conn, to: ~p"/sign-in")

      user ->
        case Accounts.get_active_session(id) do
          %Session{user_id: user_id} when user_id == user.id ->
            conn
            |> SessionCookie.sign_out(id)
            |> put_flash(:info, "Signed out of that session.")
            |> redirect(to: post_delete_path(conn))

          _ ->
            # Not the current user's row (or already revoked / missing).
            # Treat as a no-op; don't disclose whose row it was.
            redirect(conn, to: post_delete_path(conn))
        end
    end
  end

  def sign_out_everywhere(conn, _params) do
    case current_user(conn) do
      nil ->
        redirect(conn, to: ~p"/sign-in")

      user ->
        _ = Accounts.revoke_all_sessions_for_user(user)

        conn
        |> SessionCookie.sign_out_all()
        |> put_flash(:info, "Signed out on every device.")
        |> redirect(to: ~p"/")
    end
  end

  defp current_user(conn), do: conn.assigns[:current_user]

  # If signing out the active session leaves the cookie empty,
  # FetchCurrentUser will drop it on the next request and the user
  # will land at "/" anonymous. If another session is still in the
  # cookie, we redirect back to /workspace/account on that session.
  defp post_delete_path(_conn), do: ~p"/workspace/account"
end
