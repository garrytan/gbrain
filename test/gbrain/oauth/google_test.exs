defmodule GBrain.OAuth.GoogleTest do
  use ExUnit.Case, async: false

  alias GBrain.OAuth.Google

  describe "authorize_url/1" do
    setup do
      # `config/0` reads :gbrain :oauth :google. Tests below pin a
      # known client_id + scope list so the URL output is stable.
      prior = Application.get_env(:gbrain, :oauth, [])

      Application.put_env(:gbrain, :oauth,
        google: [
          client_id: "client.apps.googleusercontent.com",
          client_secret: "secret",
          scopes: ["openid", "email", "profile"]
        ]
      )

      on_exit(fn -> Application.put_env(:gbrain, :oauth, prior) end)
      :ok
    end

    test "builds the authorize endpoint with required params" do
      url =
        Google.authorize_url(
          state: "csrf-abc",
          redirect_uri: "https://gbrain.lol/auth/google/callback"
        )

      uri = URI.parse(url)
      assert uri.scheme == "https"
      assert uri.host == "accounts.google.com"
      assert uri.path == "/o/oauth2/v2/auth"

      query = URI.decode_query(uri.query)
      assert query["client_id"] == "client.apps.googleusercontent.com"
      assert query["redirect_uri"] == "https://gbrain.lol/auth/google/callback"
      assert query["response_type"] == "code"
      assert query["state"] == "csrf-abc"
      assert query["scope"] == "openid email profile"
      assert query["access_type"] == "offline"
      assert query["prompt"] == "consent"
    end

    test "raises if :state is missing (CSRF protection required)" do
      assert_raise KeyError, fn ->
        Google.authorize_url(redirect_uri: "https://x/y")
      end
    end

    test "raises if :redirect_uri is missing" do
      assert_raise KeyError, fn ->
        Google.authorize_url(state: "abc")
      end
    end

    test "raises if no :oauth config is present (catches deploy misconfig)" do
      Application.delete_env(:gbrain, :oauth)

      assert_raise RuntimeError, ~r/Missing :gbrain, :oauth, :google config/, fn ->
        Google.authorize_url(state: "x", redirect_uri: "y")
      end
    end
  end

  describe "refresh_access_token/1" do
    test "returns :no_refresh_token for nil" do
      assert {:error, :no_refresh_token} = Google.refresh_access_token(nil)
    end

    test "returns :no_refresh_token for empty string" do
      assert {:error, :no_refresh_token} = Google.refresh_access_token("")
    end

    test "returns :no_refresh_token for non-binary" do
      assert {:error, :no_refresh_token} = Google.refresh_access_token(123)
      assert {:error, :no_refresh_token} = Google.refresh_access_token(%{})
    end

    # NOTE: the happy-path HTTP branch (calls Google's /token) is verified by:
    #   1. GBrain.OAuth.Google.TokensTest — exercises the full mint pipeline
    #      with an injected refresher, which proves the caller contract.
    #   2. The end-to-end backfill run documented in PR #15's screenshots —
    #      the Phoenix endpoint actually minted a live Google access_token
    #      that fetched 2027 real Gmail messages.
    # Stubbing Req here without adding Req.Test/Bypass wiring would just
    # duplicate the mint/3 test layer, so we stop at the argument guards.
  end
end
