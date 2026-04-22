defmodule GStackWeb.API.TenantTokenController do
  @moduledoc """
  Tenant-facing API for minting short-lived Google access tokens.

  Called from inside tenant containers by the credential-gateway recipe
  (hosted-provider mode). Bearer auth via `TenantBearerAuth` plug.

  Rate-limited per tenant: 20 mints/minute. A compromised bearer can't
  use the endpoint to drain our Google API quota.

  Every mint — success or failure — writes a row to `token_mint_audit`
  via GoogleTokens.mint/3. Audit is non-blocking.
  """

  use GStackWeb, :controller

  alias GStack.OAuth.Google.Tokens, as: GoogleTokens
  alias GStack.RateLimit

  @mint_limit_per_minute 20
  @accounts_limit_per_minute 60

  def show(conn, %{"account" => account}) do
    tenant = conn.assigns.tenant

    with :ok <- RateLimit.check(:token_mint, tenant.id, @mint_limit_per_minute, 60) do
      mint_opts = [caller_ip: caller_ip(conn)]

      case GoogleTokens.mint(tenant, account, mint_opts) do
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
          conn |> put_status(404) |> json(%{error: "account not connected", account: account})

        {:error, :no_refresh_token} ->
          conn |> put_status(409) |> json(%{error: "refresh token missing for account", account: account})

        {:error, :invalid_account} ->
          conn |> put_status(400) |> json(%{error: "invalid account parameter"})

        {:error, :tenant_has_no_user} ->
          conn |> put_status(409) |> json(%{error: "tenant has no linked user"})

        {:error, reason} ->
          conn
          |> put_status(502)
          |> json(%{error: "token refresh failed", detail: inspect(reason)})
      end
    else
      {:error, {:rate_limited, retry_after}} ->
        conn
        |> put_resp_header("retry-after", Integer.to_string(retry_after))
        |> put_status(429)
        |> json(%{error: "rate limit exceeded", retry_after_seconds: retry_after})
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

    with :ok <- RateLimit.check(:token_accounts, tenant.id, @accounts_limit_per_minute, 60) do
      conn
      |> put_status(200)
      |> json(%{accounts: GoogleTokens.accounts(tenant)})
    else
      {:error, {:rate_limited, retry_after}} ->
        conn
        |> put_resp_header("retry-after", Integer.to_string(retry_after))
        |> put_status(429)
        |> json(%{error: "rate limit exceeded", retry_after_seconds: retry_after})
    end
  end

  defp caller_ip(conn) do
    case conn.remote_ip do
      nil -> nil
      ip -> ip |> :inet.ntoa() |> to_string()
    end
  end
end
