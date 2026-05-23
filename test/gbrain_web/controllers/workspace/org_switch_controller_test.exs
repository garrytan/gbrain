defmodule GBrainWeb.Workspace.OrgSwitchControllerTest do
  use GBrainWeb.ConnCase, async: true

  alias GBrain.Orgs.Membership
  alias GBrain.Repo

  import GBrain.TestHelpers

  defp join!(user, org, role) do
    {:ok, m} =
      %{org_id: org.id, user_id: user.id, role: role}
      |> Membership.changeset()
      |> Repo.insert()

    m
  end

  defp signed_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> GBrainWeb.Auth.SessionCookie.sign_in(user)
  end

  describe "POST /workspace/switch" do
    test "valid switch sets :active_org_id and redirects to the org dashboard", %{conn: conn} do
      user = user_fixture(email: "switcher@overton.xyz")
      org_a = org_fixture(creator: user, name: "Alpha")
      org_b = org_fixture(name: "Beta")
      join!(user, org_b, :member)

      conn =
        conn
        |> signed_in(user)
        |> post(~p"/workspace/switch", %{"org_id" => org_b.id})

      assert redirected_to(conn) == ~p"/workspace/orgs/#{org_b.id}"
      assert Plug.Conn.get_session(conn, :active_org_id) == org_b.id

      # Sanity: another org exists but isn't the one we switched to.
      assert Repo.get!(GBrain.Orgs.Org, org_a.id)
    end

    test "non-member silently bounced to /workspace/", %{conn: conn} do
      user = user_fixture(email: "outsider@overton.xyz")
      _own_org = org_fixture(creator: user, name: "Mine")
      stranger_org = org_fixture(name: "Stranger")

      conn =
        conn
        |> signed_in(user)
        |> post(~p"/workspace/switch", %{"org_id" => stranger_org.id})

      assert redirected_to(conn) == ~p"/workspace/"
      assert Plug.Conn.get_session(conn, :active_org_id) == nil
    end

    test "nonexistent org_id silently bounced", %{conn: conn} do
      user = user_fixture()
      _own = org_fixture(creator: user, name: "Mine")

      conn =
        conn
        |> signed_in(user)
        |> post(~p"/workspace/switch", %{"org_id" => 999_999_999})

      assert redirected_to(conn) == ~p"/workspace/"
      assert Plug.Conn.get_session(conn, :active_org_id) == nil
    end

    test "missing org_id param redirects to /workspace/", %{conn: conn} do
      user = user_fixture()
      _own = org_fixture(creator: user, name: "Mine")

      conn =
        conn
        |> signed_in(user)
        |> post(~p"/workspace/switch", %{})

      assert redirected_to(conn) == ~p"/workspace/"
    end

    test "string org_id (matches what an HTML form would submit)", %{conn: conn} do
      user = user_fixture()
      _own = org_fixture(creator: user, name: "Mine")
      other = org_fixture(name: "Other")
      join!(user, other, :admin)

      conn =
        conn
        |> signed_in(user)
        |> post(~p"/workspace/switch", %{"org_id" => Integer.to_string(other.id)})

      assert redirected_to(conn) == ~p"/workspace/orgs/#{other.id}"
      assert Plug.Conn.get_session(conn, :active_org_id) == other.id
    end
  end
end
