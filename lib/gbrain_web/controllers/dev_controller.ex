defmodule GBrainWeb.DevController do
  @moduledoc """
  Dev-only login bypass. Lets you sign in as any user by email without going
  through Google OAuth. Creates the user on the fly if missing, then runs
  the same `Orgs.ensure_default_for/1` the prod sign-in path uses (so
  domain-based auto-join behaves identically).

  Routes are only mounted when `:dev_routes` is true (see router).

  Deliberately uses `Phoenix.Controller` directly instead of
  `use GBrainWeb, :controller` — the latter pulls in `verified_routes`
  (which references `GBrainWeb.Router`), and combined with the router's
  reference to this module would extend the existing 17-module web
  cycle by one. We don't need `~p` sigils here, so we skip the import
  and stay outside the cycle.
  """
  use Phoenix.Controller, formats: [:html]
  import Plug.Conn

  alias GBrain.{Accounts, Orgs}

  plug :ensure_dev_only

  def login(conn, %{"email" => email}) when is_binary(email) and email != "" do
    user = Accounts.find_or_create_user_by_email!(email)
    {:ok, _org} = Orgs.ensure_default_for(user)

    conn
    |> put_session(:user_id, user.id)
    |> put_flash(:info, "Signed in as #{user.email}")
    |> redirect(to: redirect_target(conn))
  end

  def login(conn, _params) do
    conn
    |> put_flash(:error, "email param required")
    |> redirect(to: redirect_target(conn))
  end

  def logout(conn, _params) do
    conn
    |> configure_session(drop: true)
    |> redirect(to: "/")
  end

  defp redirect_target(conn) do
    case get_req_header(conn, "referer") do
      [ref | _] -> URI.parse(ref).path || "/"
      _ -> "/"
    end
  end

  defp ensure_dev_only(conn, _opts) do
    if GBrainWeb.DevToolbar.enabled?() do
      conn
    else
      conn
      |> send_resp(404, "")
      |> halt()
    end
  end
end
