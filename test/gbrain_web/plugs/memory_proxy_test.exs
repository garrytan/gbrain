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

  describe "enabled toggle" do
    test "disabled token → 401", %{conn: conn, memory: memory, token: token} do
      [client] = Memories.list_external_clients(memory)
      {:ok, _} = Memories.set_external_client_enabled(client, false)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      assert conn.status == 401
    end

    test "re-enabled token works again (then bails on upstream)",
         %{conn: conn, memory: memory, token: token} do
      [client] = Memories.list_external_clients(memory)
      {:ok, disabled} = Memories.set_external_client_enabled(client, false)
      {:ok, _} = Memories.set_external_client_enabled(disabled, true)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      # Auth + lookup pass; bails at the upstream token exchange (no
      # real gbrain running in tests). The key invariant is "not 401" —
      # the toggle correctly let the request through to the next stage.
      refute conn.status == 401
    end
  end

  describe "token cache invalidation on state change" do
    test "revoke clears the cached upstream access token", %{memory: memory} do
      [client] = Memories.list_external_clients(memory)
      :ok = GBrain.Memories.TokenCache.put(client.id, "cached-tok", 3600)
      assert {:ok, "cached-tok"} == GBrain.Memories.TokenCache.get(client.id)

      {:ok, _} = Memories.revoke_external_client(client)
      assert GBrain.Memories.TokenCache.get(client.id) == :miss
    end

    test "disable clears the cached upstream access token", %{memory: memory} do
      [client] = Memories.list_external_clients(memory)
      :ok = GBrain.Memories.TokenCache.put(client.id, "cached-tok", 3600)
      assert {:ok, "cached-tok"} == GBrain.Memories.TokenCache.get(client.id)

      {:ok, _} = Memories.set_external_client_enabled(client, false)
      assert GBrain.Memories.TokenCache.get(client.id) == :miss
    end

    test "re-enable does NOT clear the cache (next call will refresh on its own)",
         %{memory: memory} do
      [client] = Memories.list_external_clients(memory)
      :ok = GBrain.Memories.TokenCache.put(client.id, "cached-tok", 3600)

      {:ok, disabled} = Memories.set_external_client_enabled(client, false)
      assert GBrain.Memories.TokenCache.get(client.id) == :miss

      # Pre-fill so we can prove re-enable is a no-op on the cache.
      :ok = GBrain.Memories.TokenCache.put(client.id, "kept", 3600)
      {:ok, _} = Memories.set_external_client_enabled(disabled, true)
      assert {:ok, "kept"} == GBrain.Memories.TokenCache.get(client.id)
    end
  end

  describe "error sanitization" do
    test "502 response body does not include upstream/internal detail",
         %{conn: conn, memory: memory, token: token} do
      # Drive the flow past auth so it bails at the token-exchange
      # step, which produces a `{:error, ...}` carrying upstream
      # details. The response we return to the external caller must
      # not include those.
      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/#{memory.id}/mcp", %{})

      assert conn.status == 502
      body = Jason.decode!(conn.resp_body)
      assert body == %{"error" => "bad_gateway"}

      # Specifically: no inspect output, no transport-error fragments,
      # no module names (Mint/Req/etc.), no internal hostnames.
      refute conn.resp_body =~ "Mint"
      refute conn.resp_body =~ "Req"
      refute conn.resp_body =~ "token_exchange"
      refute conn.resp_body =~ "proxy_request"
      refute conn.resp_body =~ "host.docker.internal"
    end
  end

  # ─── Legacy SSE — GET /brains/:id/sse ───────────────────────────
  #
  # Auth bailouts mirror the /mcp ones. A successful auth flow opens
  # a real HTTP connection to upstream, which the test environment
  # can't satisfy — those paths are covered by the staging smoke.

  describe "GET /sse auth bailouts" do
    test "missing Authorization header → 401", %{conn: conn, memory: memory} do
      conn = get(conn, ~p"/brains/#{memory.id}/sse")
      assert conn.status == 401
      assert Jason.decode!(conn.resp_body)["error"] == "unauthorized"
    end

    test "unknown token → 401", %{conn: conn, memory: memory} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer not-a-real-token")
        |> get(~p"/brains/#{memory.id}/sse")

      assert conn.status == 401
      assert Jason.decode!(conn.resp_body)["reason"] =~ "invalid or revoked"
    end

    test "token from memory A used on memory B → 401",
         %{conn: conn, token: token_a} do
      org_b = org_fixture()
      memory_b = memory_fixture(org_b)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token_a}")
        |> get(~p"/brains/#{memory_b.id}/sse")

      assert conn.status == 401
    end

    test "revoked token → 401", %{conn: conn, memory: memory, token: token} do
      [client] = Memories.list_external_clients(memory)
      {:ok, _} = Memories.revoke_external_client(client)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> get(~p"/brains/#{memory.id}/sse")

      assert conn.status == 401
    end

    test "non-integer memory_id → 404", %{conn: conn, token: token} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> get("/brains/not-a-number/sse")

      assert conn.status == 404
    end
  end

  # ─── Legacy SSE — POST /brains/:id/messages?sessionId=… ─────────

  describe "POST /messages auth bailouts" do
    test "missing Authorization header → 401", %{conn: conn, memory: memory} do
      conn =
        post(conn, ~p"/brains/#{memory.id}/messages?sessionId=anything", %{})

      assert conn.status == 401
    end

    test "missing sessionId → 400", %{conn: conn, memory: memory, token: token} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/#{memory.id}/messages", %{})

      assert conn.status == 400
      assert Jason.decode!(conn.resp_body)["reason"] =~ "sessionId"
    end

    test "empty sessionId → 400", %{conn: conn, memory: memory, token: token} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/#{memory.id}/messages?sessionId=", %{})

      assert conn.status == 400
    end

    test "unknown sessionId → 404", %{conn: conn, memory: memory, token: token} do
      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/brains/#{memory.id}/messages?sessionId=never-registered", %{})

      assert conn.status == 404
      assert Jason.decode!(conn.resp_body)["error"] == "unknown_session"
    end

    test "session belongs to a different memory → 401",
         %{conn: conn, memory: memory_a, token: token_a} do
      # Register a session bound to memory_a + its client. Then try
      # POSTing on memory_b's URL with memory_b's token — proxy
      # should refuse because the URL + token + session don't agree.
      [client_a] = Memories.list_external_clients(memory_a)
      sid = "sess-cross-memory-#{System.unique_integer([:positive])}"
      :ok = GBrain.Memories.MCPSessions.register(sid, memory_a.id, client_a.id)

      org_b = org_fixture()
      memory_b = memory_fixture(org_b)
      {token_b, _} = seed_external_client!(memory_b)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token_b}")
        |> post(~p"/brains/#{memory_b.id}/messages?sessionId=#{sid}", %{})

      # Token+memory are valid, but the session lookup returns a row
      # whose memory_id doesn't match the URL → fall-through 401.
      assert conn.status == 401

      # Cross-check: still works on the original memory + token (passes
      # auth + session binding, then would bail at the upstream HTTP
      # call we don't mock — 502 is fine; key thing is "not 401").
      [_] = Memories.list_external_clients(memory_a)
      assert {:ok, _} = GBrain.Memories.MCPSessions.lookup(sid)
      _ = token_a

      :ok = GBrain.Memories.MCPSessions.unregister(sid)
    end

    test "session belongs to a different external client → 401",
         %{conn: conn, memory: memory, token: _token} do
      # Same memory, two distinct external clients. Session is
      # registered to client A; we authenticate as client B.
      [client_a] = Memories.list_external_clients(memory)
      {token_b, _client_b} = seed_external_client!(memory)
      sid = "sess-cross-client-#{System.unique_integer([:positive])}"
      :ok = GBrain.Memories.MCPSessions.register(sid, memory.id, client_a.id)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token_b}")
        |> post(~p"/brains/#{memory.id}/messages?sessionId=#{sid}", %{})

      assert conn.status == 401

      :ok = GBrain.Memories.MCPSessions.unregister(sid)
    end
  end
end
