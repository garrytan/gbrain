defmodule GStackWeb.Plugs.TenantBearerAuthTest do
  use GStackWeb.ConnCase, async: false

  import GStack.TestHelpers
  alias GStack.Repo
  alias GStackWeb.Plugs.TenantBearerAuth

  defp tenant_with_token(token) do
    tenant = tenant_fixture()
    {:ok, t} =
      tenant
      |> Ecto.Changeset.change(%{mcp_token_encrypted: token})
      |> Repo.update()

    t
  end

  defp build_conn_for(slug, header_value) do
    conn = Phoenix.ConnTest.build_conn(:get, "/api/tenants/#{slug}/anything")
    conn = %{conn | path_params: %{"slug" => slug}}

    case header_value do
      nil -> conn
      v -> Plug.Conn.put_req_header(conn, "authorization", v)
    end
  end

  describe "call/2" do
    test "assigns :tenant when bearer matches" do
      t = tenant_with_token("correct-token")

      conn =
        build_conn_for(t.slug, "Bearer correct-token")
        |> TenantBearerAuth.call(TenantBearerAuth.init([]))

      assert conn.assigns.tenant.id == t.id
      refute conn.halted
    end

    test "halts with 401 when Authorization header is missing" do
      t = tenant_with_token("correct-token")

      conn =
        build_conn_for(t.slug, nil)
        |> TenantBearerAuth.call(TenantBearerAuth.init([]))

      assert conn.halted
      assert conn.status == 401
    end

    test "halts with 401 when Authorization header is malformed" do
      t = tenant_with_token("correct-token")

      conn =
        build_conn_for(t.slug, "Basic dXNlcjpwYXNz")
        |> TenantBearerAuth.call(TenantBearerAuth.init([]))

      assert conn.halted
      assert conn.status == 401
    end

    test "halts with 401 when bearer is present but wrong" do
      t = tenant_with_token("correct-token")

      conn =
        build_conn_for(t.slug, "Bearer WRONG")
        |> TenantBearerAuth.call(TenantBearerAuth.init([]))

      assert conn.halted
      assert conn.status == 401
    end

    test "halts with 401 when slug is unknown" do
      conn =
        build_conn_for("no-such-slug", "Bearer any")
        |> TenantBearerAuth.call(TenantBearerAuth.init([]))

      assert conn.halted
      assert conn.status == 401
    end

    test "halts with 401 when tenant has nil mcp_token_encrypted" do
      t = tenant_fixture()
      assert is_nil(t.mcp_token_encrypted)

      conn =
        build_conn_for(t.slug, "Bearer anything")
        |> TenantBearerAuth.call(TenantBearerAuth.init([]))

      assert conn.halted
      assert conn.status == 401
    end
  end
end
