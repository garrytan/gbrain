defmodule GBrain.Accounts.AssumeToken do
  @moduledoc """
  Single-use sign-in tokens for the `/dev/assume/:token/visit/*path`
  staging affordance. An operator mints one from their terminal:

      mix gbrain.assume.mint TARGET=staging EMAIL=brad@overton.xyz URL=/workspace/harnesses/57/chats TTL=15m

  Pastes the resulting URL into a browser. The controller verifies
  the token, signs them in as `brad@overton.xyz`, marks the token
  redeemed, and redirects to the embedded path.

  ## Why a parallel module to `EmailSignIn`

  Same primitive (`Phoenix.Token`) — same `secret_key_base`, same
  HMAC, same expiry semantics. Different binding model:

    * `EmailSignIn` binds the token to a browser via the `:sid`
      cookie set when the user requested the link. Replay from
      another browser fails.
    * `AssumeToken` has no prior browser context — the operator
      mints from a terminal and pastes the URL anywhere. We can't
      bind to a session, so we bind to single-use via a server-side
      jti redemption table. Replay (same browser or any other) fails.

  ## Security properties

    * **Signed** with the endpoint's `secret_key_base` (HMAC).
      Unforgeable without the secret.
    * **Expiring** via `Phoenix.Token.verify` `max_age`.
    * **Single-use** via `assume_token_redemptions` table — first
      claim INSERTs the jti; second claim hits the unique constraint
      and fails. Survives restarts.
    * **Runtime-gated** — the controller checks
      `Application.get_env(:gbrain, :assume_routes_enabled, false)`.
      Production runtime config doesn't set this, so the route
      effectively doesn't exist there.

  This is a staging tool. Don't enable it on production.
  """

  alias GBrain.Repo

  @namespace "dev/assume"
  @default_ttl_seconds 15 * 60

  @type payload :: %{
          user_id: pos_integer(),
          jti: String.t()
        }

  @doc """
  Mint a single-use sign-in token for `user_id`. Returns the
  URL-safe token to embed in the assume URL.

  Includes a random `jti` so server-side redemption can enforce
  single-use; without the nonce, two mints for the same user would
  be indistinguishable.
  """
  @spec mint(pos_integer()) :: String.t()
  def mint(user_id) when is_integer(user_id) and user_id > 0 do
    payload = %{
      user_id: user_id,
      jti: random_jti()
    }

    Phoenix.Token.sign(GBrainWeb.Endpoint, @namespace, payload)
  end

  @doc """
  Verify signature + expiry, then atomically mark the token's jti
  redeemed. Returns `{:ok, user_id}` on success.

  Possible errors:

    * `{:error, :expired}` — token's max_age exceeded.
    * `{:error, :not_found}` — bad signature, tampered, or never minted.
    * `{:error, :already_redeemed}` — single-use violated.
  """
  @spec claim(String.t(), keyword()) ::
          {:ok, pos_integer()}
          | {:error, :expired | :not_found | :already_redeemed}
  def claim(token, opts \\ []) when is_binary(token) do
    ttl = Keyword.get(opts, :ttl_seconds, @default_ttl_seconds)

    with {:ok, payload} <- verify(token, ttl),
         {:ok, user_id} <- redeem(payload) do
      {:ok, user_id}
    end
  end

  defp verify(token, ttl) do
    case Phoenix.Token.verify(GBrainWeb.Endpoint, @namespace, token, max_age: ttl) do
      {:ok, %{user_id: _, jti: _} = p} -> {:ok, p}
      {:error, :expired} -> {:error, :expired}
      {:error, _} -> {:error, :not_found}
    end
  end

  defp redeem(%{user_id: user_id, jti: jti}) do
    case Repo.insert_all(
           "assume_token_redemptions",
           [
             %{
               jti: jti,
               assumed_user_id: user_id,
               redeemed_at: DateTime.utc_now()
             }
           ],
           on_conflict: :nothing,
           conflict_target: :jti,
           returning: [:jti]
         ) do
      {1, _} ->
        {:ok, user_id}

      {0, _} ->
        # Insert was skipped — jti already exists, token has been
        # used. Single-use is the security property; refuse.
        {:error, :already_redeemed}
    end
  end

  defp random_jti do
    :crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false)
  end
end
