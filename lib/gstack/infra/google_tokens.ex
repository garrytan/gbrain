defmodule GStack.Infra.GoogleTokens do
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
  """

  alias GStack.{Accounts, OAuth}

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

  Returns `{:error, :not_connected}` if no matching identity exists.
  """
  @spec mint(GStack.Tenants.Tenant.t(), String.t(), keyword()) ::
          {:ok, mint_result()} | {:error, term()}
  def mint(tenant, account, opts \\ [])

  def mint(%{user_id: nil}, _account, _opts), do: {:error, :tenant_has_no_user}

  def mint(%{user_id: user_id}, account, opts) when is_binary(account) and account != "" do
    refresher = Keyword.get(opts, :refresher, &OAuth.Google.refresh_access_token/1)

    with identity when not is_nil(identity) <-
           Accounts.get_oauth_identity(user_id, :google, account),
         refresh_token when is_binary(refresh_token) and refresh_token != "" <-
           identity.refresh_token,
         {:ok, resp} <- refresher.(refresh_token) do
      {:ok, Map.put(resp, :account, account)}
    else
      nil -> {:error, :not_connected}
      "" -> {:error, :no_refresh_token}
      {:error, _} = err -> err
      _ -> {:error, :unknown}
    end
  end

  def mint(_tenant, _account, _opts), do: {:error, :invalid_account}

  @doc "List the Google account emails connected to a tenant's user."
  @spec accounts(GStack.Tenants.Tenant.t()) :: [String.t()]
  def accounts(%{user_id: nil}), do: []

  def accounts(%{user_id: user_id}) do
    user_id
    |> Accounts.list_oauth_identities(:google)
    |> Enum.map(& &1.email)
    |> Enum.reject(&is_nil/1)
  end
end
