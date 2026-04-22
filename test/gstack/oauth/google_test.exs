defmodule GStack.OAuth.GoogleTest do
  use ExUnit.Case, async: true

  alias GStack.OAuth.Google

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
    #   1. GStack.OAuth.Google.TokensTest — exercises the full mint pipeline
    #      with an injected refresher, which proves the caller contract.
    #   2. The end-to-end backfill run documented in PR #15's screenshots —
    #      the Phoenix endpoint actually minted a live Google access_token
    #      that fetched 2027 real Gmail messages.
    # Stubbing Req here without adding Req.Test/Bypass wiring would just
    # duplicate the mint/3 test layer, so we stop at the argument guards.
  end
end
