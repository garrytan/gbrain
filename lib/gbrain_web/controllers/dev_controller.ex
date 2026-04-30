defmodule GBrainWeb.DevController do
  @moduledoc """
  Dev console at `/dev`. Sign in as any user without going through
  Google OAuth. Creates the user on the fly if missing, then runs the
  same `Orgs.ensure_default_for/1` the prod sign-in path uses (so
  domain-based auto-join behaves identically).

  The whole controller — page + login + logout — is mounted **only when
  `:dev_routes` is true** (see router). In any other build the routes
  literally don't exist; no runtime check needed.

  Deliberately uses `Phoenix.Controller` directly instead of
  `use GBrainWeb, :controller` so the implementation doesn't pull
  `verified_routes` and join the existing web-module cycle.
  """
  use Phoenix.Controller, formats: [:html]
  import Plug.Conn

  alias GBrain.{Accounts, Orgs}

  def index(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    conn
    |> assign(:users, Accounts.list_users())
    |> assign(:branch, git_branch())
    |> assign(:workspace, workspace_name())
    |> put_view(GBrainWeb.DevHTML)
    |> render(:index)
  end

  def login(conn, %{"email" => email}) when is_binary(email) and email != "" do
    GBrainWeb.DevOnly.ensure!()

    user = Accounts.find_or_create_user_by_email!(email)
    {:ok, _org} = Orgs.ensure_default_for(user)

    conn
    |> put_session(:user_id, user.id)
    |> put_flash(:info, "Signed in as #{user.email}")
    |> redirect(to: "/")
  end

  def login(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    conn
    |> put_flash(:error, "Pick a user first.")
    |> redirect(to: "/dev")
  end

  def logout(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    conn
    |> configure_session(drop: true)
    |> redirect(to: "/dev")
  end

  defp git_branch do
    case System.cmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], stderr_to_stdout: true) do
      {out, 0} -> String.trim(out)
      _ -> "unknown"
    end
  end

  defp workspace_name, do: File.cwd!() |> Path.basename()
end
