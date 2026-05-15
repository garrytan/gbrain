defmodule GBrain.Accounts.EmailSignInTest do
  use ExUnit.Case, async: true

  alias GBrain.Accounts.EmailSignIn

  @valid_attrs %{
    email: "brad@example.com",
    session_id: "browser-A",
    ability: nil,
    return_to: nil
  }

  describe "mint/1" do
    test "returns a URL-safe opaque string" do
      token = EmailSignIn.mint(@valid_attrs)

      assert is_binary(token)
      # Phoenix.Token output is base64-shaped — no whitespace, no `/`
      # or `+` that would need URL escaping.
      refute token =~ ~r/[\s\/+]/
      assert byte_size(token) > 0
    end

    test "normalizes email casing + whitespace" do
      token = EmailSignIn.mint(%{@valid_attrs | email: "  BRAD@Example.COM "})
      assert {:ok, payload} = EmailSignIn.peek(token)
      assert payload.email == "brad@example.com"
    end

    test "stores nil for blank ability / return_to" do
      token = EmailSignIn.mint(%{@valid_attrs | ability: "", return_to: ""})
      assert {:ok, payload} = EmailSignIn.peek(token)
      assert is_nil(payload.ability)
      assert is_nil(payload.return_to)
    end

    test "carries ability + return_to round-trip when present" do
      token =
        EmailSignIn.mint(%{
          @valid_attrs
          | ability: "people-notes",
            return_to: "/checkout/harness"
        })

      assert {:ok, payload} = EmailSignIn.peek(token)
      assert payload.ability == "people-notes"
      assert payload.return_to == "/checkout/harness"
    end
  end

  describe "peek/2 — the GET interstitial check" do
    test "returns the payload on a fresh, valid token" do
      token = EmailSignIn.mint(@valid_attrs)
      assert {:ok, payload} = EmailSignIn.peek(token)
      assert payload.email == "brad@example.com"
      assert payload.sid == "browser-A"
    end

    test "returns :expired when ttl has passed" do
      token = EmailSignIn.mint(@valid_attrs)
      # ttl_seconds: 0 forces immediate expiry.
      assert {:error, :expired} = EmailSignIn.peek(token, ttl_seconds: 0)
    end

    test "returns :not_found on a tampered token" do
      token = EmailSignIn.mint(@valid_attrs)
      tampered = token <> "x"
      assert {:error, :not_found} = EmailSignIn.peek(tampered)
    end

    test "returns :not_found on a garbage string" do
      assert {:error, :not_found} = EmailSignIn.peek("definitely-not-a-token")
    end
  end

  describe "claim/3 — signature + expiry + sid binding" do
    test "returns the payload when sid matches" do
      token = EmailSignIn.mint(@valid_attrs)
      assert {:ok, payload} = EmailSignIn.claim(token, "browser-A")
      assert payload.email == "brad@example.com"
    end

    test "returns :wrong_browser when sid doesn't match" do
      token = EmailSignIn.mint(@valid_attrs)
      assert {:error, :wrong_browser} = EmailSignIn.claim(token, "some-other-browser")
    end

    test "returns :expired even before sid is checked (token gate first)" do
      token = EmailSignIn.mint(@valid_attrs)
      # Even with a matching sid, expiry blocks.
      assert {:error, :expired} = EmailSignIn.claim(token, "browser-A", ttl_seconds: 0)
    end

    test "returns :not_found on a tampered token" do
      token = EmailSignIn.mint(@valid_attrs)
      assert {:error, :not_found} = EmailSignIn.claim(token <> "x", "browser-A")
    end

    test "repeated claims with the same browser succeed (no single-use gate; replay from the requesting browser is benign)" do
      token = EmailSignIn.mint(@valid_attrs)
      assert {:ok, _} = EmailSignIn.claim(token, "browser-A")
      assert {:ok, _} = EmailSignIn.claim(token, "browser-A")
    end
  end

  describe "normalize_email/1" do
    test "trims + downcases" do
      assert EmailSignIn.normalize_email("  X@Y.Z  ") == "x@y.z"
    end
  end
end
