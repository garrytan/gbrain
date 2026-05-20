defmodule GBrainWeb.Gates.PunchController do
  @moduledoc """
  Token-punch endpoint for the `:closed` gate. Two reachable verbs:

      GET  /gate/punch — render an HTML form to paste a token
      POST /gate/punch — verify the token, set the gate-pass cookie,
                         redirect to `/`

  Why a POST endpoint instead of a `?gate_token=…` query param:
  query strings leak into browser history, server access logs, and
  `Referer:` chains. Form submissions don't (the body isn't logged
  by Fly or by Phoenix's default access-log format). For headless
  agents that prefer not to render a form, the gate plug also
  accepts an `X-Gate-Token` header on every request — no punch
  required.

  This controller is mounted outside the `:gated` pipeline so it's
  reachable even when the closed wall is up — otherwise the punch
  page would be itself walled.
  """

  use GBrainWeb, :controller

  alias GBrain.Gates.Token
  alias GBrainWeb.Gates.Closed

  require Logger

  def show(conn, _params) do
    conn
    |> put_layout(false)
    |> render(:show)
  end

  def submit(conn, %{"token" => token}) when is_binary(token) and token != "" do
    case Token.verify(token,
           audience: conn.host,
           max_ttl_seconds: Closed.max_ttl_seconds()
         ) do
      {:ok, claims} ->
        Logger.info(
          "[gate.punch] token accepted host=#{conn.host} label=#{inspect(claims["label"])} " <>
            "exp=#{claims["exp"]} ip=#{format_ip(conn)}"
        )

        max_age = max(claims["exp"] - System.system_time(:second), 1)

        conn
        |> put_resp_cookie(Closed.cookie_name(), token,
          sign: true,
          max_age: max_age,
          http_only: true,
          secure: conn.scheme == :https,
          same_site: "Lax"
        )
        |> redirect(to: "/")

      {:error, reason} ->
        Logger.info("[gate.punch] token rejected reason=#{inspect(reason)} ip=#{format_ip(conn)}")

        conn
        |> put_flash(:error, reason_message(reason))
        |> put_layout(false)
        |> render(:show)
    end
  end

  def submit(conn, _params) do
    conn
    |> put_flash(:error, "Paste a token.")
    |> put_layout(false)
    |> render(:show)
  end

  defp reason_message(:audience_mismatch), do: "That token isn't for this site."

  defp reason_message(:ttl_exceeds_policy),
    do: "That token's lifetime is longer than this gate accepts."

  defp reason_message(:expired), do: "That token has expired. Get a fresh one."
  defp reason_message(:invalid_signature), do: "That token isn't valid."
  defp reason_message(:no_gate_secret_configured), do: "This gate isn't configured for tokens."
  defp reason_message(_), do: "That token isn't valid."

  defp format_ip(conn) do
    conn.remote_ip |> :inet.ntoa() |> to_string()
  rescue
    _ -> "unknown"
  end
end
