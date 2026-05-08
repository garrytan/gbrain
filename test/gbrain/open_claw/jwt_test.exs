defmodule GBrain.OpenClaw.JWTTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.OpenClaw.Credential
  alias GBrain.OpenClaw.JWT
  alias GBrain.Repo

  setup do
    org = org_fixture()
    brain = brain_fixture(org, name: "JWT test brain")

    {:ok, _credential} =
      %{harness_id: brain.id, auth_token: "shared-secret-#{brain.id}"}
      |> Credential.create_changeset()
      |> Repo.insert()

    %{brain: brain}
  end

  describe "mint/4" do
    test "produces a token that round-trips via verify/4", %{brain: brain} do
      assert {:ok, token} = JWT.mint(brain, "GET", "/notes/foo.md")
      assert {:ok, claims} = JWT.verify(brain, token, "GET", "/notes/foo.md")

      assert claims["aud"] == "brain:#{brain.id}"
      assert claims["req"] == "GET /notes/foo.md"
      assert claims["iss"] == "gbrain-mothership"
      assert claims["sub"] == "system"
      assert is_integer(claims["iat"])
      assert is_integer(claims["exp"])
      assert claims["exp"] - claims["iat"] == 60
    end

    test "respects :ttl_seconds option", %{brain: brain} do
      assert {:ok, token} = JWT.mint(brain, "GET", "/notes", ttl_seconds: 5)
      assert {:ok, claims} = JWT.verify(brain, token, "GET", "/notes")
      assert claims["exp"] - claims["iat"] == 5
    end

    test "embeds the user_id in the sub claim when given", %{brain: brain} do
      assert {:ok, token} = JWT.mint(brain, "GET", "/notes", user_id: 42)
      assert {:ok, claims} = JWT.verify(brain, token, "GET", "/notes")
      assert claims["sub"] == "user:42"
    end

    test "errors when the brain has no openclaw credential" do
      org = org_fixture()
      orphan = brain_fixture(org)

      assert {:error, :no_credentials} = JWT.mint(orphan, "GET", "/notes")
    end
  end

  describe "verify/4" do
    test "rejects an expired token", %{brain: brain} do
      past = DateTime.add(DateTime.utc_now(), -120, :second)

      assert {:ok, token} = JWT.mint(brain, "GET", "/notes/foo.md", now: past)
      assert {:error, :expired} = JWT.verify(brain, token, "GET", "/notes/foo.md")
    end

    test "rejects a token minted for a different brain", %{brain: brain} do
      other_org = org_fixture()
      other_brain = brain_fixture(other_org)

      {:ok, _credential} =
        %{harness_id: other_brain.id, auth_token: "shared-secret-#{other_brain.id}"}
        |> Credential.create_changeset()
        |> Repo.insert()

      {:ok, other_token} = JWT.mint(other_brain, "GET", "/notes/foo.md")

      assert {:error, _reason} =
               JWT.verify(brain, other_token, "GET", "/notes/foo.md")
    end

    test "rejects a token whose req claim doesn't match the actual request", %{brain: brain} do
      assert {:ok, token} = JWT.mint(brain, "GET", "/notes/safe.md")
      assert {:error, :bad_request} = JWT.verify(brain, token, "GET", "/notes/secrets.md")
    end

    test "rejects a token signed with the wrong secret", %{brain: brain} do
      attacker_signer = Joken.Signer.create("HS256", "totally-different-secret")
      now = DateTime.to_unix(DateTime.utc_now())

      claims = %{
        "iss" => "gbrain-mothership",
        "aud" => "brain:#{brain.id}",
        "sub" => "system",
        "iat" => now,
        "exp" => now + 60,
        "req" => "GET /notes/foo.md"
      }

      {:ok, forged, _} = Joken.encode_and_sign(claims, attacker_signer)

      assert {:error, _} = JWT.verify(brain, forged, "GET", "/notes/foo.md")
    end

    test "rejects a token with alg=none (algorithm-confusion attack)", %{brain: brain} do
      # Manually craft an alg=none token. Joken refuses to *create* one, so
      # we forge it ourselves.
      header =
        %{"alg" => "none", "typ" => "JWT"} |> Jason.encode!() |> Base.url_encode64(padding: false)

      now = DateTime.to_unix(DateTime.utc_now())

      payload =
        %{
          "aud" => "brain:#{brain.id}",
          "exp" => now + 60,
          "iat" => now,
          "iss" => "gbrain-mothership",
          "req" => "GET /notes/foo.md",
          "sub" => "system"
        }
        |> Jason.encode!()
        |> Base.url_encode64(padding: false)

      forged = "#{header}.#{payload}."

      assert {:error, _} = JWT.verify(brain, forged, "GET", "/notes/foo.md")
    end
  end
end
