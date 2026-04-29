defmodule GBrain.OAuth.Google do
  @moduledoc """
  Google OAuth 2.0 flow: authorization URL, code-for-token exchange,
  and profile fetch. Uses `Req` for HTTP — no OAuth library needed.

  Sign-in only requests identity scopes (openid, email, profile). Any
  channel-specific scopes — `gmail.readonly`, `calendar.readonly`,
  Drive, etc. — get requested *incrementally* via a separate consent
  screen when a user picks an ability that requires them. Sign-in
  shouldn't ask for permission to read someone's inbox if 90% of the
  product never touches it.

  All functions are pure (config in, result out) so they're easy to
  test and to swap for a mock in controller tests.
  """

  @authorize_url "https://accounts.google.com/o/oauth2/v2/auth"
  @token_url "https://oauth2.googleapis.com/token"
  @userinfo_url "https://www.googleapis.com/oauth2/v3/userinfo"

  @doc """
  Build the Google authorization URL the user's browser should redirect to.

  Options:
    - `:state` — opaque string for CSRF protection (required)
    - `:redirect_uri` — the callback URL (required)
  """
  @spec authorize_url(keyword()) :: String.t()
  def authorize_url(opts) do
    config = config()

    params = %{
      client_id: config[:client_id],
      redirect_uri: Keyword.fetch!(opts, :redirect_uri),
      response_type: "code",
      scope: Enum.join(config[:scopes], " "),
      state: Keyword.fetch!(opts, :state),
      access_type: "offline",
      prompt: "consent"
    }

    "#{@authorize_url}?#{URI.encode_query(params)}"
  end

  @doc """
  Exchange an authorization code for tokens.

  Returns `{:ok, %{access_token, refresh_token, expires_in}}` or
  `{:error, reason}`.
  """
  @spec exchange_code(String.t(), String.t()) ::
          {:ok, map()} | {:error, term()}
  def exchange_code(code, redirect_uri) do
    config = config()

    body = %{
      code: code,
      client_id: config[:client_id],
      client_secret: config[:client_secret],
      redirect_uri: redirect_uri,
      grant_type: "authorization_code"
    }

    case Req.post(@token_url, form: body) do
      {:ok, %{status: 200, body: %{"access_token" => _} = resp}} ->
        {:ok,
         %{
           access_token: resp["access_token"],
           refresh_token: resp["refresh_token"],
           expires_in: resp["expires_in"]
         }}

      {:ok, %{body: body}} ->
        {:error, body["error_description"] || body["error"] || "token exchange failed"}

      {:error, reason} ->
        {:error, reason}
    end
  end

  @typedoc """
  Google profile returned from /userinfo. `sub` is Google's stable account ID —
  the identity key. `email` can change (user renames) so it's treated as display only.
  `email_verified` reflects Google's claim that the user has proven control of
  the mailbox; sign-in is gated on this in the controller.
  """
  @type profile :: %{
          sub: String.t(),
          email: String.t(),
          email_verified: boolean(),
          name: String.t() | nil,
          picture: String.t() | nil
        }

  @doc """
  Fetch the user's profile using an access token.

  Returns `{:ok, profile}` or `{:error, reason}`. Rejects responses missing `sub` —
  without it we can't establish a stable identity.
  """
  @spec fetch_profile(String.t()) :: {:ok, profile()} | {:error, term()}
  def fetch_profile(access_token) do
    case Req.get(@userinfo_url, headers: [{"authorization", "Bearer #{access_token}"}]) do
      {:ok, %{status: 200, body: %{"sub" => sub} = body}} when is_binary(sub) and sub != "" ->
        {:ok,
         %{
           sub: sub,
           email: body["email"],
           email_verified: body["email_verified"] == true,
           name: body["name"],
           picture: body["picture"]
         }}

      {:ok, %{status: 200, body: body}} ->
        {:error, "Google userinfo missing sub: #{inspect(body)}"}

      {:ok, %{status: status, body: body}} ->
        {:error, "Google userinfo returned #{status}: #{inspect(body)}"}

      {:error, reason} ->
        {:error, reason}
    end
  end

  @doc """
  Exchange a refresh token for a fresh access token. Used by the hosted
  token-mint endpoint so tenant containers never hold long-lived Google
  credentials — they call Phoenix to get a short-lived access token and
  Phoenix does the refresh on their behalf using our app's client_secret.

  Returns `{:ok, %{access_token, expires_in, scope}}` or `{:error, reason}`.
  """
  @spec refresh_access_token(String.t()) :: {:ok, map()} | {:error, term()}
  def refresh_access_token(refresh_token) when is_binary(refresh_token) and refresh_token != "" do
    config = config()

    body = %{
      client_id: config[:client_id],
      client_secret: config[:client_secret],
      refresh_token: refresh_token,
      grant_type: "refresh_token"
    }

    case Req.post(@token_url, form: body) do
      {:ok, %{status: 200, body: %{"access_token" => token} = resp}} ->
        {:ok,
         %{
           access_token: token,
           expires_in: resp["expires_in"] || 3600,
           scope: resp["scope"]
         }}

      {:ok, %{body: body}} ->
        {:error, body["error_description"] || body["error"] || "refresh failed"}

      {:error, reason} ->
        {:error, reason}
    end
  end

  def refresh_access_token(_), do: {:error, :no_refresh_token}

  defp config do
    Application.get_env(:gbrain, :oauth)[:google] ||
      raise "Missing :gbrain, :oauth, :google config"
  end
end
