defmodule GStackWeb.API.TenantTokenControllerTest do
  use GStackWeb.ConnCase, async: false

  import GStack.TestHelpers
  alias GStack.Repo

  setup do
    # Make sure the rate-limit table is clean between tests. `:ets.delete_all_objects`
    # is safe — the GenServer recreates keys on first increment.
    :ets.delete_all_objects(GStack.RateLimit)
    :ok
  end

  # --- fixtures ----------------------------------------------------

  defp tenant_with_mcp_token(mcp_token) do
    tenant = tenant_fixture()

    {:ok, tenant} =
      tenant
      |> Ecto.Changeset.change(%{mcp_token_encrypted: mcp_token})
      |> Repo.update()

    tenant
  end

  defp tenant_with_user_and_google(mcp_token, email) do
    tenant = tenant_with_mcp_token(mcp_token)

    user =
      %GStack.Accounts.User{}
      |> Ecto.Changeset.change(%{email: email, name: "Test"})
      |> Repo.insert!()

    {:ok, _} =
      Repo.query(
        """
        INSERT INTO oauth_identities
          (user_id, provider, uid, sub, email, access_token, refresh_token,
           token_expires_at, inserted_at, updated_at)
        VALUES ($1, 'google', $2, $3, $2, $4, $5, $6, NOW(), NOW())
        """,
        [
          user.id,
          email,
          email,
          encrypt("access-#{email}"),
          encrypt("refresh-#{email}"),
          DateTime.utc_now() |> DateTime.add(3600, :second)
        ]
      )

    {:ok, tenant} =
      tenant
      |> Ecto.Changeset.change(%{user_id: user.id})
      |> Repo.update()

    tenant
  end

  defp encrypt(plaintext) do
    {:ok, ciphertext} = GStack.Encrypted.Binary.dump(plaintext)
    ciphertext
  end

  defp auth(conn, token), do: put_req_header(conn, "authorization", "Bearer #{token}")

  # --- auth --------------------------------------------------------

  describe "bearer auth" do
    test "rejects missing Authorization header with 401", %{conn: conn} do
      t = tenant_with_mcp_token("tok-xyz")
      conn = get(conn, ~p"/api/tenants/#{t.slug}/google/accounts")
      assert json_response(conn, 401) == %{"error" => "unauthorized"}
    end

    test "rejects wrong bearer with 401", %{conn: conn} do
      t = tenant_with_mcp_token("tok-xyz")
      conn = conn |> auth("WRONG") |> get(~p"/api/tenants/#{t.slug}/google/accounts")
      assert conn.status == 401
    end

    test "rejects unknown slug with 401", %{conn: conn} do
      conn = conn |> auth("any") |> get(~p"/api/tenants/does-not-exist/google/accounts")
      assert conn.status == 401
    end

    test "accepts matching bearer", %{conn: conn} do
      t = tenant_with_user_and_google("good-token", "a@example.com")
      conn = conn |> auth("good-token") |> get(~p"/api/tenants/#{t.slug}/google/accounts")
      assert %{"accounts" => ["a@example.com"]} = json_response(conn, 200)
    end
  end

  # --- /google/accounts --------------------------------------------

  describe "GET /google/accounts" do
    test "returns empty list when tenant has no user", %{conn: conn} do
      t = tenant_with_mcp_token("tok")
      conn = conn |> auth("tok") |> get(~p"/api/tenants/#{t.slug}/google/accounts")
      assert json_response(conn, 200) == %{"accounts" => []}
    end

    test "returns the user's linked Google emails", %{conn: conn} do
      t = tenant_with_user_and_google("tok", "first@x.com")
      conn = conn |> auth("tok") |> get(~p"/api/tenants/#{t.slug}/google/accounts")
      assert %{"accounts" => ["first@x.com"]} = json_response(conn, 200)
    end
  end

  # --- /google/access-token ---------------------------------------

  describe "GET /google/access-token" do
    test "400 when account query param is missing", %{conn: conn} do
      t = tenant_with_mcp_token("tok")
      conn = conn |> auth("tok") |> get(~p"/api/tenants/#{t.slug}/google/access-token")
      assert %{"error" => err} = json_response(conn, 400)
      assert err =~ "missing"
    end

    test "404 when requested account is not connected", %{conn: conn} do
      t = tenant_with_user_and_google("tok", "only@x.com")

      conn =
        conn
        |> auth("tok")
        |> get(~p"/api/tenants/#{t.slug}/google/access-token?account=stranger@x.com")

      assert %{"error" => "account not connected"} = json_response(conn, 404)
    end

    # NOTE: the real happy-path (refresher invoked, token returned) is exercised
    # at the GoogleTokens.mint/3 unit-test layer where the refresher can be
    # injected. Bypassing the HTTP stack for the refresher here would require
    # wiring opts through the controller just for tests, so we rely on:
    #   - mint/3 tests verify the refresher branch
    #   - this test verifies the controller's auth + param + error mapping
  end

  # --- rate limiting -----------------------------------------------

  describe "rate limit" do
    test "returns 429 once /accounts limit is exceeded", %{conn: conn} do
      t = tenant_with_user_and_google("tok", "a@x.com")

      # Limit is 60/min. Burn through it.
      for _ <- 1..60 do
        c = conn |> auth("tok") |> get(~p"/api/tenants/#{t.slug}/google/accounts")
        assert c.status == 200
      end

      over = conn |> auth("tok") |> get(~p"/api/tenants/#{t.slug}/google/accounts")
      assert over.status == 429

      body = json_response(over, 429)
      assert body["error"] =~ "rate limit"
      assert body["retry_after_seconds"] >= 1

      # Retry-After header set for compliance.
      assert get_resp_header(over, "retry-after") |> List.first() =~ ~r/^\d+$/
    end
  end
end
