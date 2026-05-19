defmodule GBrainWeb.Gates.Maintenance do
  @moduledoc """
  Maintenance gate. While active, requests through the `:gated`
  pipeline get bounced to `/maintenance` — a single-screen "we're
  working on it" page. Admins (`GBrainWeb.Ministry.Auth.admin?/1`)
  pass through so the team can still operate the site during a
  controlled outage.

  Flip on via `targets/<target>/manifest.exs` (`gates: [:maintenance]`)
  or by `GBRAIN_GATES=maintenance` for a one-off local override.

  ## Coverage note

  Today this plug only fires on scopes that pipe through `:gated`
  (workspace primarily). Marketing, sign-in, billing webhooks, and the
  inference proxy keep serving — intentional, so the data plane stays
  up while the UI is being patched. If we need true site-wide
  blackout, widen `:gated`'s reach in the router rather than
  reimplementing the gate.
  """

  import Plug.Conn
  import Phoenix.Controller, only: [redirect: 2]

  require Logger

  alias GBrainWeb.Ministry.Auth

  def init(opts), do: opts

  def call(conn, _opts) do
    if Auth.admin?(conn.assigns[:current_user]) do
      conn
    else
      emit_denied(conn)

      conn
      |> redirect(to: "/maintenance")
      |> halt()
    end
  end

  defp emit_denied(conn) do
    user = conn.assigns[:current_user]

    metadata = %{
      gate: :maintenance,
      path: conn.request_path,
      method: conn.method,
      ip: conn.remote_ip |> :inet.ntoa() |> to_string(),
      user_id: user && user.id
    }

    :telemetry.execute([:gbrain, :gate, :denied], %{count: 1}, metadata)

    Logger.info(
      "[gate.maintenance] denied #{conn.method} #{conn.request_path} ip=#{metadata.ip} user_id=#{inspect(metadata.user_id)}"
    )
  end
end
