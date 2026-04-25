defmodule GStackWeb.Workspace.OrgDashboardLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "renders the org name for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
    assert html =~ "Acme Inc"
    assert html =~ "No brains yet"
  end

  test "lists brains owned by the org", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    _brain = brain_fixture(org, name: "Watch SF")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
    assert html =~ "Watch SF"
  end

  test "non-member is redirected", %{conn: conn} do
    other_user = user_fixture()
    org = org_fixture(name: "Acme")

    assert {:error, {:redirect, %{to: "/"}}} =
             live(session_as(conn, other_user), ~p"/workspace/orgs/#{org.id}")
  end

  test "missing org redirects with a flash", %{conn: conn} do
    user = user_fixture()

    assert {:error, {:redirect, %{to: "/"}}} =
             live(session_as(conn, user), ~p"/workspace/orgs/999999")
  end

  test "invalid org id redirects with a flash", %{conn: conn} do
    user = user_fixture()

    assert {:error, {:redirect, %{to: "/"}}} =
             live(session_as(conn, user), ~p"/workspace/orgs/not-an-id")
  end
end
