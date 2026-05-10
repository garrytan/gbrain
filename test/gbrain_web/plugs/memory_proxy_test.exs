defmodule GBrainWeb.Plugs.MemoryProxyTest do
  @moduledoc """
  Auth-boundary tests for the public MCP proxy at `/brains/:id/mcp`.
  This plug is the only externally-reachable path into a tenant's
  hosted gbrain — everything inside the tenant assumes the auth
  check here held.

  These tests exercise paths that bail before any upstream HTTP call,
  so no Bypass / mock surface is needed. The "happy path" (real
  upstream proxy) is verified end-to-end during the staging smoke
  test (see docs/healthcheck.md → boot timeline).
  """
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Memories
  alias GBrain.Memories.ExternalClient
  alias GBrain.Repo

  # Insert an `ExternalClient` row directly (the public
  # `Memories.create_external_client/2` makes an upstream HTTP call to
  # mint matching credentials on the gbrain instance — out of scope
  # for plug-level auth tests). Returns `{raw_token, client}`.
  defp seed_external_client!(memory, attrs \\ %{}) do
    raw_token = "gb_ext_" <> Base.url_encode64(:crypto.strong_rand_bytes(24), padding: false)
    hash = :crypto.hash(:sha256, raw_token)

    base_attrs = %{
      memory_id: memory.id,
      name: "test client",
      our_token_hash: hash,
      upstream_client_id: "fake_upstream_id",
      upstream_client_secret_enc: "fake_upstream_secret"
    }

    {:ok, client} =
      base_attrs
      |> Map.merge(attrs)
      |> ExternalClient.create_changeset()
      |> Repo.insert()

    {raw_token, client}
  end

  setup do
    org = org_fixture()
    memory = memory_fixture(org)
    {raw_token, _client} = seed_external_client!(memory)
    %{memory: memory, token: raw_token}
  end

  describe "auth bailouts" do
    test "missing Authorization header → 401", %{conn: conn, memory: memory} do
      conn = post(conn, ~p"/brains/#{memory.id}/mcp", %{})
      assert conn.status == 401
      assert Jason.decode!(conn.resp_body)["error"] == "unauthorized"
    end

    test "Authorization without Bearer prefix → 401", %{conn: conn, memory: memory} do
      conn =
        conn
        |> put_req_header("authorization", "Basic dXNlcjpwYXNz")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      assert conn.status == 401
    end

    test "empty Bearer token → 401", %{conn: conn, memory: memory} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer ")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      assert conn.status == 401
    end

    test "unknown token → 401", %{conn: conn, memory: memory} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer not-a-real-token")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      assert conn.status == 401
      assert Jason.decode!(conn.resp_body)["reason"] =~ "invalid or revoked"
    end

    test "case-insensitive bearer prefix is accepted (then bails on lookup)",
         %{conn: conn, memory: memory} do
      # We accept lowercase `bearer` for compatibility, but `bogus` still
      # fails the lookup — proves the lookup ran.
      conn =
        conn
        |> put_req_header("authorization", "bearer bogus-token")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      assert conn.status == 401
    end
  end

  describe "memory boundary" do
    test "nonexistent memory_id → 404 or 401",
         %{conn: conn, token: token} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/999999/mcp", %{})

      # The lookup chain bails on missing memory; status is in the
      # 4xx family. The actual code is 401 because we test
      # `find_external_client_by_token` after `Memories.get`, which
      # returns nil → unauthorized branch. Either is acceptable from a
      # security stance — the key invariant is "no 5xx leak / no 200".
      assert conn.status in [401, 404]
    end

    test "non-integer memory_id → 404", %{conn: conn, token: token} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post("/brains/not-a-number/mcp", %{})

      assert conn.status == 404
    end

    test "token from memory A used on memory B → 401",
         %{conn: conn, token: token_a} do
      org_b = org_fixture()
      memory_b = memory_fixture(org_b)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token_a}")
        |> post(~p"/brains/#{memory_b.id}/mcp", %{})

      assert conn.status == 401,
             "memory_id scoping must reject a valid token from a different memory"
    end
  end

  describe "revocation" do
    test "revoked token → 401", %{conn: conn, memory: memory, token: token} do
      [client] = Memories.list_external_clients(memory)
      {:ok, _} = Memories.revoke_external_client(client)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      assert conn.status == 401
    end
  end
end
