defmodule GStack.OAuth.Google.TokensTest do
  use GStack.DataCase, async: true

  alias GStack.OAuth.Google.Tokens, as: GoogleTokens
  import GStack.TestHelpers

  defp user_with_google(email) do
    user =
      %GStack.Accounts.User{}
      |> Ecto.Changeset.change(%{
        email: email,
        name: "Test #{email}",
        picture: nil
      })
      |> GStack.Repo.insert!()

    _ = insert_google_identity!(user, email)
    user
  end

  defp insert_google_identity!(user, email) do
    # Raw SQL insert — the oauth_identities table has a `sub` NOT NULL column
    # in the live DB that isn't declared in the Ecto schema (preexisting drift
    # from Brad's work). Going through the changeset would fail with a NULL
    # constraint violation. This bypass keeps the token-mint tests focused on
    # token-mint behavior, not on that unrelated schema inconsistency.
    {:ok, ciphertext_access} = GStack.Encrypted.Binary.dump("at-#{email}")
    {:ok, ciphertext_refresh} = GStack.Encrypted.Binary.dump("rt-#{email}")
    now = DateTime.utc_now() |> DateTime.truncate(:microsecond)
    exp = DateTime.add(now, 3600, :second)

    {:ok, _} =
      GStack.Repo.query(
        """
        INSERT INTO oauth_identities
          (user_id, provider, uid, sub, email, access_token, refresh_token,
           token_expires_at, inserted_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        """,
        [
          user.id,
          "google",
          email,
          email,
          email,
          ciphertext_access,
          ciphertext_refresh,
          exp,
          now,
          now
        ]
      )

    :ok
  end

  defp stub_refresh(token) do
    {:ok,
     %{
       access_token: "fresh-#{token}",
       expires_in: 3599,
       scope: "https://www.googleapis.com/auth/gmail.readonly"
     }}
  end

  describe "mint/3" do
    test "returns a fresh access token for a connected account" do
      user = user_with_google("a@example.com")
      {:ok, tenant} = tenant_with_user(user)

      assert {:ok, result} =
               GoogleTokens.mint(tenant, "a@example.com", refresher: &stub_refresh/1)

      assert result.access_token == "fresh-rt-a@example.com"
      assert result.expires_in == 3599
      assert result.account == "a@example.com"
    end

    test "is multi-account: picks the refresh token for the requested email" do
      user = user_with_google("first@x.com")
      _ = add_google_identity(user, "second@y.com")
      {:ok, tenant} = tenant_with_user(user)

      assert {:ok, r1} =
               GoogleTokens.mint(tenant, "first@x.com", refresher: &stub_refresh/1)

      assert {:ok, r2} =
               GoogleTokens.mint(tenant, "second@y.com", refresher: &stub_refresh/1)

      assert r1.access_token =~ "first@x.com"
      assert r2.access_token =~ "second@y.com"
      assert r1.access_token != r2.access_token
    end

    test "returns :not_connected when the requested account isn't linked" do
      user = user_with_google("only@example.com")
      {:ok, tenant} = tenant_with_user(user)

      assert {:error, :not_connected} =
               GoogleTokens.mint(tenant, "stranger@example.com", refresher: &stub_refresh/1)
    end

    test "returns :tenant_has_no_user for detached tenants" do
      tenant = tenant_fixture()
      assert {:error, :tenant_has_no_user} = GoogleTokens.mint(tenant, "a@example.com")
    end

    test "propagates refresh errors from Google" do
      user = user_with_google("bad@example.com")
      {:ok, tenant} = tenant_with_user(user)

      failing_refresher = fn _ -> {:error, "invalid_grant"} end

      assert {:error, "invalid_grant"} =
               GoogleTokens.mint(tenant, "bad@example.com", refresher: failing_refresher)
    end
  end

  describe "accounts/1" do
    test "lists every Google email linked to the tenant's user" do
      user = user_with_google("primary@x.com")
      _ = add_google_identity(user, "second@y.com")
      {:ok, tenant} = tenant_with_user(user)

      accounts = GoogleTokens.accounts(tenant) |> Enum.sort()
      assert accounts == ["primary@x.com", "second@y.com"]
    end

    test "returns [] for tenants with no user" do
      tenant = tenant_fixture()
      assert GoogleTokens.accounts(tenant) == []
    end
  end

  # --- helpers -----------------------------------------------------

  defp tenant_with_user(user) do
    tenant = tenant_fixture()

    tenant
    |> Ecto.Changeset.change(%{user_id: user.id})
    |> GStack.Repo.update()
  end

  defp add_google_identity(user, email), do: insert_google_identity!(user, email)
end
