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
    2. **Valid gate-token cookie.** Set by `POST /gate/punch`.
       Persists for the cookie's max-age. Primary path for humans.
    3. **Valid `X-Gate-Token` header.** Stateless per-request path
       for curl-based tools that don't want to round-trip the punch
       endpoint or carry cookies.
    4. **Otherwise.** Redirect to `/closed`.

  ## How tokens get presented

  - **Humans:** POST to `/gate/punch` (HTML form), gate verifies,
    sets cookie, redirect.
  - **curl / scripts:** send `X-Gate-Token: <jwt>` on every request.
    No round-trip to punch, no cookie.

  Deliberately not supported: query-param punch. URL params leak
  into browser history, server access logs, and `Referer:` chains.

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
      token = cookie_token(conn) || header_token(conn) -> grant_or_wall(conn, token)
      true -> wall(conn)
    end
  end

  defp cookie_token(conn) do
    conn = fetch_cookies(conn, signed: [@cookie])

    case conn.cookies[@cookie] do
      t when is_binary(t) and t != "" -> t
      _ -> nil
    end
  end

  defp header_token(conn) do
    case get_req_header(conn, @header) do
      [t | _] when is_binary(t) and t != "" -> t
      _ -> nil
    end
  end

  defp grant_or_wall(conn, token) do
    case GBrain.Gates.Token.verify(token,
           audience: conn.host,
           max_ttl_seconds: @max_ttl_seconds
         ) do
      {:ok, _claims} -> conn
      {:error, _reason} -> wall(conn)
    end
  end

  defp wall(conn) do
    conn
    |> redirect(to: "/closed")
    |> halt()
  end
end
