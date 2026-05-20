defmodule GBrain.Accounts.AssumeTokenTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Accounts.AssumeToken

  describe "mint/1 + claim/2" do
    test "round-trips a token and returns the user_id" do
      user = user_fixture()

      token = AssumeToken.mint(user.id)
      assert is_binary(token)

      assert {:ok, user_id} = AssumeToken.claim(token)
      assert user_id == user.id
    end

    test "single-use — a second claim returns :already_redeemed" do
      user = user_fixture()
      token = AssumeToken.mint(user.id)

      assert {:ok, user_id} = AssumeToken.claim(token)
      assert user_id == user.id
      assert {:error, :already_redeemed} = AssumeToken.claim(token)
    end

    test "tampered token returns :not_found" do
      user = user_fixture()
      token = AssumeToken.mint(user.id)

      # Flip the last character.
      tampered = String.slice(token, 0..-2//1) <> "x"

      assert {:error, :not_found} = AssumeToken.claim(tampered)
    end

    test "expired token returns :expired" do
      user = user_fixture()
      token = AssumeToken.mint(user.id)

      # ttl_seconds: 0 means everything is past expiry.
      assert {:error, :expired} = AssumeToken.claim(token, ttl_seconds: 0)
    end

    test "two distinct tokens minted for the same user can both be claimed independently" do
      user = user_fixture()

      t1 = AssumeToken.mint(user.id)
      t2 = AssumeToken.mint(user.id)

      assert {:ok, _} = AssumeToken.claim(t1)
      assert {:ok, _} = AssumeToken.claim(t2)
    end
  end
end
