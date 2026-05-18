defmodule GBrainWeb.Auth.OvertonOnly do
  @moduledoc """
  Authorization gate that admits only signed-in users whose email
  address belongs to the `overton.xyz` domain.

  Same shape as `GBrainWeb.Ministry.Auth`: a Plug for the HTTP pipeline,
  an `on_mount/4` hook for LiveView re-checking, and a shared
  `overton?/1` predicate. Anyone who isn't an Overton user gets a
  **404** rather than a 403 so the gated route doesn't advertise
  itself.

  Domain match is case-insensitive. `Brad@Overton.xyz` is the same
  Overton user as `brad@overton.xyz`. Subdomains are not admitted:
  the email host must be exactly `overton.xyz`.

  Used to gate the brand workshop at `/branding/plates/new` and the
  rest of `/branding/plates/*` so the team can use it in staging and
  production without exposing the tool publicly.
  """

  import Plug.Conn

  alias GBrain.Accounts.User

  @domain "overton.xyz"

  # Local dev and the test suite leave the gate open via
  # `config :gbrain, :overton_gate_open?, true` in dev.exs / test.exs.
  # The flag is unset in prod / staging so the gate is strict there.
  defp gate_open?, do: Application.get_env(:gbrain, :overton_gate_open?, false)

  @doc "Predicate: is this user an Overton team member?"
  @spec overton?(User.t() | nil) :: boolean()
  def overton?(%User{email: email}) when is_binary(email) do
    case String.split(email, "@", parts: 2) do
      [_local, host] -> String.downcase(host) == @domain
      _ -> false
    end
  end

  def overton?(_), do: false

  # ── Plug for the HTTP pipeline ─────────────────────────────────────

  def init(opts), do: opts

  def call(conn, _opts) do
    user_id = get_session(conn, "user_id") || get_session(conn, :user_id)
    user = user_id && GBrain.Accounts.get_user(user_id)

    cond do
      gate_open?() ->
        Plug.Conn.assign(conn, :current_user, user)

      overton?(user) ->
        Plug.Conn.assign(conn, :current_user, user)

      true ->
        raise Phoenix.Router.NoRouteError, conn: conn, router: GBrainWeb.Router
    end
  end

  # ── LiveView on_mount hook ─────────────────────────────────────────

  def on_mount(:require_overton, _params, session, socket) do
    user_id = session["user_id"] || session[:user_id]
    user = user_id && GBrain.Accounts.get_user(user_id)

    cond do
      gate_open?() ->
        {:cont, Phoenix.Component.assign(socket, :current_user, user)}

      overton?(user) ->
        {:cont, Phoenix.Component.assign(socket, :current_user, user)}

      true ->
        # The HTTP pipeline already 404s anonymous + non-Overton
        # requests, so this branch only fires if a session loses
        # standing mid-flight. Drop them to the marketing root.
        {:halt, Phoenix.LiveView.redirect(socket, to: "/")}
    end
  end
end
