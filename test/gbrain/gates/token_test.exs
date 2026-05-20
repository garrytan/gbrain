defmodule GBrain.Gates.TokenTest do
  use ExUnit.Case, async: true

  alias GBrain.Gates.Token

  @secret "test-gate-secret-32-bytes-padding-padding-padding"

  describe "mint/1" do
    test "returns a JWT string with the four claims" do
      assert {:ok, jwt} =
               Token.mint(
                 audience: "gbrain.lol",
                 ttl_seconds: 900,
                 label: "cypress",
                 secret: @secret
               )

      assert is_binary(jwt)
      assert {:ok, claims} = decode_unsafe(jwt)
      assert claims["aud"] == "gbrain.lol"
      assert claims["label"] == "cypress"
      assert is_integer(claims["iat"])
      assert is_integer(claims["exp"])
      assert claims["exp"] - claims["iat"] == 900
    end

    test "rejects missing audience" do
      assert {:error, :audience_required} =
               Token.mint(audience: "", ttl_seconds: 900, label: "x", secret: @secret)
    end

    test "rejects missing label" do
      assert {:error, :label_required} =
               Token.mint(audience: "gbrain.lol", ttl_seconds: 900, label: "", secret: @secret)
    end

    test "rejects non-positive TTL" do
      assert {:error, :ttl_must_be_positive} =
               Token.mint(audience: "gbrain.lol", ttl_seconds: 0, label: "x", secret: @secret)

      assert {:error, :ttl_must_be_positive} =
               Token.mint(audience: "gbrain.lol", ttl_seconds: -10, label: "x", secret: @secret)
    end

    test "rejects when no secret is configured" do
      assert {:error, :no_gate_secret_configured} =
               Token.mint(audience: "gbrain.lol", ttl_seconds: 900, label: "x", secret: nil)
    end
  end

  describe "verify/2" do
    test "accepts a freshly-minted token" do
      {:ok, jwt} = mint(900)

      assert {:ok, claims} =
               Token.verify(jwt,
                 audience: "gbrain.lol",
                 max_ttl_seconds: 1800,
                 secret: @secret
               )

      assert claims["aud"] == "gbrain.lol"
      assert claims["label"] == "cypress"
    end

    test "rejects when audience doesn't match" do
      {:ok, jwt} = mint(900)

      assert {:error, :audience_mismatch} =
               Token.verify(jwt,
                 audience: "gbrain.io",
                 max_ttl_seconds: 1800,
                 secret: @secret
               )
    end

    test "rejects 6h token at a 30m gate — the bounded-blast-radius property" do
      # Token claims a 6-hour lifetime (valid signature, valid aud,
      # not yet expired) — gate policy is 30 min. The gate REJECTS
      # even though signature + aud + exp are all fine. This is what
      # bounds the damage if a gate_secret leaks.
      {:ok, six_hour_token} = mint(6 * 60 * 60)

      assert {:error, :ttl_exceeds_policy} =
               Token.verify(six_hour_token,
                 audience: "gbrain.lol",
                 max_ttl_seconds: 30 * 60,
                 secret: @secret
               )
    end

    test "accepts a token whose TTL equals the gate's max exactly" do
      # Edge: exactly at the limit. We accept (<=, not <).
      {:ok, jwt} = mint(1800)

      assert {:ok, _claims} =
               Token.verify(jwt,
                 audience: "gbrain.lol",
                 max_ttl_seconds: 1800,
                 secret: @secret
               )
    end

    test "rejects an expired token" do
      # iat/exp in the past — Joken's default validator catches this.
      now = System.system_time(:second)
      past_iat = now - 7200
      past_exp = now - 3600

      forged_claims = %{
        "aud" => "gbrain.lol",
        "iat" => past_iat,
        "exp" => past_exp,
        "label" => "cypress"
      }

      {:ok, jwt, _} =
        Token.generate_and_sign(forged_claims, Joken.Signer.create("HS256", @secret))

      assert {:error, :expired} =
               Token.verify(jwt,
                 audience: "gbrain.lol",
                 max_ttl_seconds: 1800,
                 secret: @secret
               )
    end

    test "rejects when signed with a different secret" do
      {:ok, jwt} = mint(900)

      assert {:error, :invalid_signature} =
               Token.verify(jwt,
                 audience: "gbrain.lol",
                 max_ttl_seconds: 1800,
                 secret: "different-secret-different-different"
               )
    end

    test "rejects garbage" do
      assert {:error, :invalid_signature} =
               Token.verify("not.a.jwt",
                 audience: "gbrain.lol",
                 max_ttl_seconds: 1800,
                 secret: @secret
               )
    end

    test "rejects non-string inputs" do
      assert {:error, :not_a_string} = Token.verify(nil, audience: "g", max_ttl_seconds: 1)
      assert {:error, :not_a_string} = Token.verify(123, audience: "g", max_ttl_seconds: 1)
    end

    test "rejects when no secret is configured" do
      assert {:error, :no_gate_secret_configured} =
               Token.verify("anything",
                 audience: "gbrain.lol",
                 max_ttl_seconds: 1800,
                 secret: nil
               )
    end
  end

  defp mint(ttl_seconds) do
    Token.mint(
      audience: "gbrain.lol",
      ttl_seconds: ttl_seconds,
      label: "cypress",
      secret: @secret
    )
  end

  # Decode without verifying — for asserting on claims directly in tests.
  defp decode_unsafe(jwt) do
    [_header, payload, _sig] = String.split(jwt, ".")

    payload
    |> Base.url_decode64!(padding: false)
    |> Jason.decode()
  end
end
