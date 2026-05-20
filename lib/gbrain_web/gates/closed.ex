defmodule GBrainWeb.Gates.Closed do
  @moduledoc """
  HTTP-pipeline enforcement for the `:closed` gate. Paired with
  `GBrainWeb.Auth.SignupGate` (auth-callback layer, blocks new
  signups) — together they wall a target's marketing site from random
  traffic while leaving allow-listed signups + existing-user access +
  operator/agent punch-throughs working.

  ## Access ladder

  In order (first match wins):

    1. **Signed-in user.** Existing access stands — the gate only
       admits, doesn't block.
    2. **Valid gate-token cookie.** Set by the punch endpoint and
       persists for the cookie's max-age.
    3. **Valid `X-Gate-Token: <jwt>` header.** Stateless headless-
       agent path: every request carries the header; the gate
       verifies and lets it through without setting any cookie.
       Best for AI-driven browsers that control headers per request.
    4. **Otherwise.** Redirect to `/closed`.

  ## How NOT to present a token

  - **No query-string punch.** URL params leak into browser history,
    server access logs, and `Referer:` chains. We deliberately do
    not accept `?gate_token=...`. Use the header (for agents) or the
    POST punch endpoint (for humans) instead.

  ## Token policy

  Tokens are bounded by THIS gate's `@max_ttl_seconds`. A token
  signed for 6h presented to a 30m gate is rejected even with a
  valid signature — bounds blast radius when the gate secret leaks.
  See `GBrain.Gates.Token` for the wire format + verify ladder.
  """

  @behaviour Plug

  import Plug.Conn
  import Phoenix.Controller, only: [redirect: 2]

  require Logger

  # Gate policy: maximum lifetime we accept on a token. A token claiming
  # a longer TTL is rejected regardless of signature validity. Hard-
  # coded here rather than configured so the operator who flips the
  # gate on doesn't have to remember a second knob.
  @max_ttl_seconds 30 * 60

  @cookie "gbrain_gate_pass"
  @header "x-gate-token"

  @doc """
  Gate's max-TTL policy, exposed so the punch controller can use the
  same value when setting cookie max-age.
  """
  def max_ttl_seconds, do: @max_ttl_seconds

  @doc """
  Cookie name the gate looks for. Exposed so the punch controller
  sets the right one.
  """
  def cookie_name, do: @cookie

  @impl Plug
  def init(opts), do: opts

  @impl Plug
  def call(conn, _opts) do
    cond do
      conn.assigns[:current_user] -> conn
      cookie_grants?(conn) -> conn
      header_grants?(conn) -> conn
      true -> wall(conn)
    end
  end

  defp cookie_grants?(conn) do
    conn = fetch_cookies(conn, signed: [@cookie])

    case conn.cookies[@cookie] do
      token when is_binary(token) and token != "" ->
        verify_for(conn, token) == :ok

      _ ->
        false
    end
  end

  defp header_grants?(conn) do
    case get_req_header(conn, @header) do
      [token | _] when is_binary(token) and token != "" ->
        case verify_for(conn, token) do
          :ok ->
            Logger.info(
              "[gate.closed] header token accepted host=#{conn.host} ip=#{format_ip(conn)}"
            )

            true

          :error ->
            false
        end

      _ ->
        false
    end
  end

  defp wall(conn) do
    conn
    |> redirect(to: "/closed")
    |> halt()
  end

  defp verify_for(conn, token) do
    case GBrain.Gates.Token.verify(token,
           audience: conn.host,
           max_ttl_seconds: @max_ttl_seconds
         ) do
      {:ok, _claims} -> :ok
      {:error, _reason} -> :error
    end
  end

  defp format_ip(conn) do
    conn.remote_ip |> :inet.ntoa() |> to_string()
  rescue
    _ -> "unknown"
  end
end
