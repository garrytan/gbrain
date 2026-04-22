defmodule GStack.OAuth.Google.Tokens do
  @moduledoc """
  Mints short-lived Google access tokens for tenant containers.

  Tenant containers never hold long-lived Google credentials. When they
  need to hit Gmail/Calendar, they call Phoenix's token-mint endpoint
  which delegates here. We look up the user's refresh token, exchange
  it at Google using our verified app's client_secret, and return the
  short-lived access token to the container.

  Harm-reduction versus injecting refresh tokens into containers:
    - client_secret never leaves Phoenix
    - refresh tokens never leave the DB
    - revocation is instant (stop minting)
    - rotation is one env var change

  Every mint attempt — success and failure — writes a row to
  `token_mint_audit` via `GStack.Audit`. That's the forensic trail for
  "what Gmail data did tenant X pull, and when?" during incident
  response.
  """

  require Logger
  alias GStack.{Accounts, Audit}
  alias GStack.OAuth.Google

  @type mint_result :: %{
          access_token: String.t(),
          expires_in: pos_integer(),
          scope: String.t() | nil,
          account: String.t()
        }

  @doc """
  Mint an access token for a specific Google account connected to a tenant's user.

  Multi-account aware: if the user has both jamison@overton.xyz and
  jamison@garryslist.org connected, the caller must specify which one.

  Options:
    - `:refresher` — injectable refresh function for tests (default: OAuth.Google.refresh_access_token/1)
    - `:caller_ip` — optional string, recorded on the audit row

  Returns `{:error, :not_connected}` if no matching identity exists.
  """
  @spec mint(GStack.Tenants.Tenant.t(), String.t(), keyword()) ::
          {:ok, mint_result()} | {:error, term()}
  def mint(tenant, account, opts \\ [])

  def mint(%{user_id: nil} = tenant, account, opts) do
    audit(tenant, account, :other, "tenant_has_no_user", opts)
    {:error, :tenant_has_no_user}
  end

  def mint(%{user_id: user_id} = tenant, account, opts)
      when is_binary(account) and account != "" do
    refresher = Keyword.get(opts, :refresher, &Google.refresh_access_token/1)

    case Accounts.get_oauth_identity(user_id, :google, account) do
      nil ->
        audit(tenant, account, :not_connected, nil, opts)
        {:error, :not_connected}

      identity ->
        do_mint_with_identity(tenant, account, identity, refresher, opts)
    end
  end

  def mint(tenant, account, opts) do
    audit(tenant, inspect(account), :invalid_account, "non-string or empty", opts)
    {:error, :invalid_account}
  end

  defp do_mint_with_identity(tenant, account, identity, refresher, opts) do
    case identity.refresh_token do
      rt when is_binary(rt) and rt != "" ->
        case refresher.(rt) do
          {:ok, resp} ->
            audit(tenant, account, :success, nil, Keyword.put(opts, :scope, resp[:scope]))
            {:ok, Map.put(resp, :account, account)}

          {:error, reason} = err ->
            audit(tenant, account, :refresh_failed, stringify(reason), opts)
            err

          other ->
            # Surface unexpected shapes instead of masking as `:unknown`.
            Logger.warning("GoogleTokens.mint: unexpected refresher return: #{inspect(other)}")
            audit(tenant, account, :other, "unexpected_refresher_return: #{inspect(other)}", opts)
            {:error, {:unexpected_refresher_return, other}}
        end

      _ ->
        audit(tenant, account, :no_refresh_token, nil, opts)
        {:error, :no_refresh_token}
    end
  end

  @doc "List the Google account emails connected to a tenant's user."
  @spec accounts(GStack.Tenants.Tenant.t()) :: [String.t()]
  def accounts(%{user_id: nil}), do: []

  def accounts(%{user_id: user_id}) do
    user_id
    |> Accounts.list_oauth_identities(:google)
    |> Enum.map(& &1.email)
    |> Enum.reject(&is_nil/1)
  end

  # --- audit -----------------------------------------------------

  defp audit(tenant, account, outcome, reason, opts) do
    Audit.record_token_mint(%{
      tenant_id: Map.get(tenant, :id),
      account_email: account,
      outcome: outcome,
      error_reason: reason,
      scope: Keyword.get(opts, :scope),
      caller_ip: Keyword.get(opts, :caller_ip)
    })
  end

  defp stringify(reason) when is_binary(reason), do: reason
  defp stringify(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp stringify(reason), do: inspect(reason)
end
