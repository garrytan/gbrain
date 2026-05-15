defmodule GBrain.Accounts.EmailSignIn do
  @moduledoc """
  Magic-link sign-in. State is carried between two signed places —
  the browser's session cookie (which holds `:sid`) and the link
  itself (which holds the email + the `sid` it was minted against).
  Neither side trusts the other in isolation: a claim only succeeds
  when both verify and the values agree.

  No database row backs a sign-in. The link is a `Phoenix.Token` —
  HMAC-signed with the endpoint's `secret_key_base`, expires after
  15 minutes by default, tamper-detected on decode.

  Why this works:

    * The token can't be forged — only the server has the secret.
    * The token can't be reused after expiry — `Phoenix.Token.verify`
      enforces `max_age`.
    * The link alone gets the attacker nothing — without the
      cookie carrying the matching `:sid`, claim fails with
      `:wrong_browser`. The cookie can't be forged either (signed by
      the same secret).
    * Single-use isn't enforced because it's redundant with the
      session-id binding: replay from the SAME browser is the same
      user signing in twice; replay from any OTHER browser fails the
      binding check. The cookie is the actual capability.
  """

  @namespace "auth/email"
  @default_ttl_seconds 15 * 60

  @type mint_attrs :: %{
          required(:email) => String.t(),
          required(:session_id) => String.t(),
          optional(:ability) => String.t() | nil,
          optional(:return_to) => String.t() | nil
        }

  @type payload :: %{
          email: String.t(),
          sid: String.t(),
          ability: String.t() | nil,
          return_to: String.t() | nil
        }

  @doc """
  Mint a signed token carrying the email + the binding `:sid`. The
  returned string is the URL-safe token to embed in the magic link.
  """
  @spec mint(mint_attrs()) :: String.t()
  def mint(attrs) do
    payload = %{
      email: normalize_email(attrs.email),
      sid: attrs.session_id,
      ability: blank_to_nil(attrs[:ability]),
      return_to: blank_to_nil(attrs[:return_to])
    }

    Phoenix.Token.sign(GBrainWeb.Endpoint, @namespace, payload)
  end

  @doc """
  Verify a token's signature and expiry. Does NOT check session-id
  binding — use this on the GET interstitial so email scanners can
  render the page without tripping the binding logic.

  `:ttl_seconds` defaults to 15 minutes.
  """
  @spec peek(String.t(), keyword()) ::
          {:ok, payload()} | {:error, :expired | :not_found}
  def peek(token, opts \\ []) do
    ttl = Keyword.get(opts, :ttl_seconds, @default_ttl_seconds)

    case Phoenix.Token.verify(GBrainWeb.Endpoint, @namespace, token, max_age: ttl) do
      {:ok, %{} = payload} -> {:ok, payload}
      {:error, :expired} -> {:error, :expired}
      {:error, _other} -> {:error, :not_found}
    end
  end

  @doc """
  Verify signature + expiry, then enforce session-id binding against
  the current browser's `:sid`. Returns the payload on success.

    * `{:ok, payload}` — caller can sign in.
    * `{:error, :wrong_browser}` — token decoded but `sid` doesn't
      match. Render the "copy URL to original browser" page.
    * `{:error, :expired | :not_found}` — invalid for any other
      reason.
  """
  @spec claim(String.t(), String.t(), keyword()) ::
          {:ok, payload()} | {:error, :wrong_browser | :expired | :not_found}
  def claim(token, session_id, opts \\ []) do
    case peek(token, opts) do
      {:ok, %{sid: ^session_id} = payload} -> {:ok, payload}
      {:ok, _payload} -> {:error, :wrong_browser}
      {:error, _} = err -> err
    end
  end

  @doc "Trim + downcase an email."
  @spec normalize_email(String.t()) :: String.t()
  def normalize_email(email) when is_binary(email),
    do: email |> String.trim() |> String.downcase()

  defp blank_to_nil(nil), do: nil
  defp blank_to_nil(""), do: nil
  defp blank_to_nil(other), do: other
end
