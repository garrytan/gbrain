defmodule GBrainWeb.Ministry.Auth do
  @moduledoc """
  Authorization for the `/ministry` namespace.

  V1 is an email allow-list — `:admin_emails` in app config (default
  in `config.exs`, override via `GBRAIN_ADMIN_EMAILS`). Anyone whose
  current-user email is not on the list gets a **404**, not a 403:
  the admin section's existence isn't part of the public surface.

  Used in two places:

    * `call/2` — Plug for the `/ministry` HTTP pipeline. Runs before
      LiveView's WS upgrade so the initial GET is the 404.
    * `on_mount/4` — LiveView hook that re-checks on every mount so
      a session that loses admin status (email rotated, list
      shortened) can't keep clicking around.

  Both share `admin?/1`. Don't reimplement the predicate elsewhere.
  """

  import Plug.Conn

  alias GBrain.Accounts.User

  @doc """
  Predicate: does this user belong to the admin allow-list?

  `nil` (anonymous) is never admin. Email comparison is case-
  insensitive — a user signing in as `Brad@overton.xyz` is still
  the same admin as `brad@overton.xyz`.
  """
  @spec admin?(User.t() | nil) :: boolean()
  def admin?(%User{email: email}) when is_binary(email) do
    String.downcase(email) in admin_emails()
  end

  def admin?(_), do: false

  @doc "The current allow-list, lowercased and normalised."
  @spec admin_emails() :: [String.t()]
  def admin_emails do
    :gbrain
    |> Application.get_env(:admin_emails, [])
    |> Enum.map(&String.downcase/1)
  end

  # ── Plug for the /ministry HTTP pipeline ───────────────────────────────

  def init(opts), do: opts

  def call(conn, _opts) do
    user_id = get_session(conn, "user_id") || get_session(conn, :user_id)
    user = user_id && GBrain.Accounts.get_user(user_id)

    if admin?(user) do
      Plug.Conn.assign(conn, :current_user, user)
    else
      raise Phoenix.Router.NoRouteError, conn: conn, router: GBrainWeb.Router
    end
  end

  # ── LiveView on_mount hook ─────────────────────────────────────────

  def on_mount(:require_admin, _params, session, socket) do
    user_id = session["user_id"] || session[:user_id]
    user = user_id && GBrain.Accounts.get_user(user_id)

    if admin?(user) do
      {:cont, Phoenix.Component.assign(socket, :current_user, user)}
    else
      # The HTTP pipeline already 404s anonymous + non-admin requests,
      # so this branch only fires if a session loses admin status
      # mid-flight (email rotated, allow-list shortened). Drop them.
      {:halt, Phoenix.LiveView.redirect(socket, to: "/")}
    end
  end
end
