defmodule GBrainWeb.Gates.Waitlist do
  @moduledoc """
  Pre-launch (and future capacity-throttle) gate. Halts requests
  through the `:gated` pipeline that aren't entitled to provision
  brains:

    * Anonymous user → redirect to `/` (the chameleon landing renders
      the waitlist signup CTA).
    * Signed-in but not approved → redirect to `/waitlist/status`.
    * Admin (`GBrainWeb.Ministry.Auth.admin?/1`) → pass through. Otherwise
      flipping `gates: [:waitlist]` would lock admins out of their own
      site.
    * Signed-in and approved → pass through.

  This gate has no allowlist — the `:gated` pipeline IS the allowlist.
  Public scopes don't pipe through `:gated`, so this plug never sees
  marketing pages, OAuth callbacks, healthchecks, webhooks, etc.

  Defense in depth: the same approval check runs at the LV layer
  (`GBrainWeb.Workspace.WaitlistMount`) and at the data layer
  (`GBrain.Harnesses.create/2`). The HTTP plug is the primary gate; the
  others catch bypasses.
  """

  import Plug.Conn
  import Phoenix.Controller, only: [redirect: 2]

  require Logger

  alias GBrain.Waitlist
  alias GBrainWeb.Ministry.Auth

  def init(opts), do: opts

  def call(conn, _opts) do
    user = conn.assigns[:current_user]

    cond do
      Auth.admin?(user) -> conn
      Waitlist.approved?(user) -> conn
      user -> deny(conn, user, "/waitlist/status", :unapproved)
      # Anonymous on `/` already sees the chameleon waitlist landing —
      # redirecting to `/` would loop if the marketing scope itself is
      # gated. Let it through; the controller renders the right thing.
      conn.request_path == "/" -> conn
      true -> deny(conn, nil, "/", :anonymous)
    end
  end

  defp deny(conn, user, target, reason) do
    emit_denied(conn, user, reason)

    conn
    |> redirect(to: target)
    |> halt()
  end

  # Emits a `[:gbrain, :gate, :denied]` telemetry event so denials
  # show up in operator metrics / alerting / log scraping. Phase 1
  # also logs at info — easy to grep, easy to spot a probe pattern
  # against staging/prod. The user_id (when present) lets us
  # distinguish "one signed-in user keeps trying" from "20 IPs
  # crawling everything anonymously."
  defp emit_denied(conn, user, reason) do
    metadata = %{
      gate: :waitlist,
      reason: reason,
      path: conn.request_path,
      method: conn.method,
      ip: conn.remote_ip |> :inet.ntoa() |> to_string(),
      user_id: user && user.id
    }

    :telemetry.execute([:gbrain, :gate, :denied], %{count: 1}, metadata)

    Logger.info(
      "[gate.waitlist] denied #{reason} #{conn.method} #{conn.request_path} ip=#{metadata.ip} user_id=#{inspect(metadata.user_id)}"
    )
  end
end
