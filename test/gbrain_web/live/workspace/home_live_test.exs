defmodule GBrainWeb.Workspace.HomeLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "/workspace as a router" do
    test "single-org user is redirected straight into their org", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      assert {:error, {:redirect, %{to: to}}} = live(session_as(conn, user), ~p"/workspace")
      assert to == "/workspace/orgs/#{org.id}"
    end

    test "multi-org user sees a picker listing all their orgs", %{conn: conn} do
      user = user_fixture()
      org_a = org_fixture(creator: user, name: "Acme")
      org_b = org_fixture(creator: user, name: "Globex")

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace")

      # Picker UI: each org card links to its dashboard.
      assert html =~ "Pick a workspace"
      assert html =~ "Acme"
      assert html =~ "Globex"
      assert html =~ ~s|href="/workspace/orgs/#{org_a.id}"|
      assert html =~ ~s|href="/workspace/orgs/#{org_b.id}"|
    end

    test "anonymous visit redirects to /", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace")
    end
  end

  describe "picker — brain count summary" do
    test "shows a per-org count of brains", %{conn: conn} do
      user = user_fixture()
      org_a = org_fixture(creator: user, name: "Has-brains")
      _b1 = harness_fixture(org_a)
      _b2 = harness_fixture(org_a)
      _org_b = org_fixture(creator: user, name: "Empty")

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace")

      # 2 brains in one, 0 in the other.
      assert html =~ "2 brains"
      assert html =~ "No brains yet"
    end
  end
end
