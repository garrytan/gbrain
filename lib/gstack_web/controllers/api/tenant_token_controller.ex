defmodule GStackWeb.API.TenantTokenController do
  @moduledoc """
  Tenant-facing API for minting short-lived Google access tokens.

  Called from inside tenant containers by the credential-gateway recipe
  (hosted-provider mode). Bearer auth via `TenantBearerAuth` plug.

  Response is cache-friendly for the duration returned by Google — the
  container-side gateway caches for `expires_in - 60s`.
  """

  use GStackWeb, :controller

  alias GStack.Infra.GoogleTokens

  def show(conn, %{"account" => account}) do
    tenant = conn.assigns.tenant

    case GoogleTokens.mint(tenant, account) do
      {:ok, %{access_token: token, expires_in: expires, scope: scope, account: acct}} ->
        conn
        |> put_status(200)
        |> json(%{
          access_token: token,
          expires_in: expires,
          scope: scope,
          account: acct,
          token_type: "Bearer"
        })

      {:error, :not_connected} ->
        conn
        |> put_status(404)
        |> json(%{error: "account not connected", account: account})

      {:error, :no_refresh_token} ->
        conn
        |> put_status(409)
        |> json(%{error: "refresh token missing for account", account: account})

      {:error, reason} ->
        conn
        |> put_status(502)
        |> json(%{error: "token refresh failed", detail: inspect(reason)})
    end
  end

  def show(conn, _params) do
    conn
    |> put_status(400)
    |> json(%{
      error: "missing required query param: account",
      hint: "Call /accounts first to see which Google accounts are connected"
    })
  end

  def accounts(conn, _params) do
    tenant = conn.assigns.tenant
    accounts = GoogleTokens.accounts(tenant)

    conn
    |> put_status(200)
    |> json(%{accounts: accounts})
  end
end
