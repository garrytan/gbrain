defmodule GBrain.Harnesses.OpenClaw.JWTTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.JWT
  alias GBrain.Repo

  setup do
    org = org_fixture()
    harness = harness_fixture(org, name: "JWT test brain")

    {:ok, _credential} =
      %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
      |> Credential.create_changeset()
      |> Repo.insert()

    %{harness: harness}
  end

  describe "mint/4" do
    test "produces a token that round-trips via verify/4", %{harness: harness} do
      assert {:ok, token} = JWT.mint(harness, "GET", "/gbrain/notes/foo.md")
      assert {:ok, claims} = JWT.verify(harness, token, "GET", "/gbrain/notes/foo.md")

      assert claims["aud"] == "brain:#{harness.id}"
      assert claims["req"] == "GET /gbrain/notes/foo.md"
      assert claims["iss"] == "gbrain-mothership"
      assert claims["sub"] == "system"
      assert is_integer(claims["iat"])
      assert is_integer(claims["exp"])
      assert claims["exp"] - claims["iat"] == 60
    end

    test "respects :ttl_seconds option", %{harness: harness} do
      assert {:ok, token} = JWT.mint(harness, "GET", "/gbrain/notes", ttl_seconds: 5)
      assert {:ok, claims} = JWT.verify(harness, token, "GET", "/gbrain/notes")
      assert claims["exp"] - claims["iat"] == 5
    end

    test "embeds the user_id in the sub claim when given", %{harness: harness} do
      assert {:ok, token} = JWT.mint(harness, "GET", "/gbrain/notes", user_id: 42)
      assert {:ok, claims} = JWT.verify(harness, token, "GET", "/gbrain/notes")
      assert claims["sub"] == "user:42"
    end

    test "errors when the brain has no openclaw credential" do
      org = org_fixture()
      orphan = harness_fixture(org)

      assert {:error, :no_credentials} = JWT.mint(orphan, "GET", "/gbrain/notes")
    end
  end

  describe "verify/4" do
    test "rejects an expired token", %{harness: harness} do
      past = DateTime.add(DateTime.utc_now(), -120, :second)

      assert {:ok, token} = JWT.mint(harness, "GET", "/gbrain/notes/foo.md", now: past)
      assert {:error, :expired} = JWT.verify(harness, token, "GET", "/gbrain/notes/foo.md")
    end

    test "rejects a token minted for a different brain", %{harness: harness} do
      other_org = org_fixture()
      other_harness = harness_fixture(other_org)

      {:ok, _credential} =
        %{harness_id: other_harness.id, auth_token: "shared-secret-#{other_harness.id}"}
        |> Credential.create_changeset()
        |> Repo.insert()

      {:ok, other_token} = JWT.mint(other_harness, "GET", "/gbrain/notes/foo.md")

      assert {:error, _reason} =
               JWT.verify(harness, other_token, "GET", "/gbrain/notes/foo.md")
    end

    test "rejects a token whose req claim doesn't match the actual request", %{harness: harness} do
      assert {:ok, token} = JWT.mint(harness, "GET", "/gbrain/notes/safe.md")

      assert {:error, :bad_request} =
               JWT.verify(harness, token, "GET", "/gbrain/notes/secrets.md")
    end

    test "rejects a token signed with the wrong secret", %{harness: harness} do
      attacker_signer = Joken.Signer.create("HS256", "totally-different-secret")
      now = DateTime.to_unix(DateTime.utc_now())

      claims = %{
        "iss" => "gbrain-mothership",
        "aud" => "harness:#{harness.id}",
        "sub" => "system",
        "iat" => now,
        "exp" => now + 60,
        "req" => "GET /gbrain/notes/foo.md"
      }

      {:ok, forged, _} = Joken.encode_and_sign(claims, attacker_signer)

      assert {:error, _} = JWT.verify(harness, forged, "GET", "/gbrain/notes/foo.md")
    end

    test "rejects a token with alg=none (algorithm-confusion attack)", %{harness: harness} do
      # Manually craft an alg=none token. Joken refuses to *create* one, so
      # we forge it ourselves.
      header =
        %{"alg" => "none", "typ" => "JWT"} |> Jason.encode!() |> Base.url_encode64(padding: false)

      now = DateTime.to_unix(DateTime.utc_now())

      payload =
        %{
          "aud" => "harness:#{harness.id}",
          "exp" => now + 60,
          "iat" => now,
          "iss" => "gbrain-mothership",
          "req" => "GET /gbrain/notes/foo.md",
          "sub" => "system"
        }
        |> Jason.encode!()
        |> Base.url_encode64(padding: false)

      forged = "#{header}.#{payload}."

      assert {:error, _} = JWT.verify(harness, forged, "GET", "/gbrain/notes/foo.md")
    end
  end
end
