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
    2. **Valid gate-token cookie.** Browser-side punch. Set by step 3
       on first arrival and persists for the cookie's max-age.
    3. **Valid `?gate_token=…` query parameter.** Operator + headless
       agent path. The plug verifies via `GBrain.Gates.Token.verify/2`,
       sets a session cookie scoped to the token's lifetime, then
       redirects to the same path without the param so refreshes
       don't keep the secret in browser history.
    4. **Otherwise.** Redirect to `/closed`.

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
  @query_param "gate_token"

  @impl Plug
  def init(opts), do: opts

  @impl Plug
  def call(conn, _opts) do
    cond do
      conn.assigns[:current_user] -> conn
      cookie_grants?(conn) -> conn
      token_in_query?(conn) -> accept_query_token(conn)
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

  defp token_in_query?(conn) do
    conn = fetch_query_params(conn)

    case conn.query_params[@query_param] do
      token when is_binary(token) and token != "" -> verify_for(conn, token) == :ok
      _ -> false
    end
  end

  defp accept_query_token(conn) do
    conn = fetch_query_params(conn)
    token = conn.query_params[@query_param]

    # We already verified in token_in_query?/1; re-decode to read claims
    # for the audit log + cookie TTL. Verification is cheap (HS256).
    case GBrain.Gates.Token.verify(token,
           audience: conn.host,
           max_ttl_seconds: @max_ttl_seconds
         ) do
      {:ok, claims} ->
        Logger.info(
          "[gate.closed] token accepted host=#{conn.host} label=#{inspect(claims["label"])} " <>
            "exp=#{claims["exp"]} ip=#{format_ip(conn)}"
        )

        max_age = max(claims["exp"] - System.system_time(:second), 1)

        conn
        |> put_resp_cookie(@cookie, token,
          sign: true,
          max_age: max_age,
          http_only: true,
          secure: secure_cookie?(conn),
          same_site: "Lax"
        )
        |> redirect(to: strip_token_param(conn))
        |> halt()

      {:error, _reason} ->
        wall(conn)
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

  # Strip the `?gate_token=…` param from the URL so the cookie alone
  # carries authority going forward — keeps the secret out of browser
  # history, server access logs, and any `Referer:` chains.
  defp strip_token_param(conn) do
    other_params =
      conn.query_params
      |> Map.delete(@query_param)
      |> URI.encode_query()

    case other_params do
      "" -> conn.request_path
      query -> conn.request_path <> "?" <> query
    end
  end

  defp secure_cookie?(conn), do: conn.scheme == :https

  defp format_ip(conn) do
    conn.remote_ip |> :inet.ntoa() |> to_string()
  rescue
    _ -> "unknown"
  end
end
