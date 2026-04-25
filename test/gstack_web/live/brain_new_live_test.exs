defmodule GStackWeb.BrainNewLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "admin sees the form with plan choices", %{conn: conn} do
    admin = user_fixture()
    org = org_fixture(creator: admin)

    {:ok, _view, html} = live(session_as(conn, admin), ~p"/orgs/#{org.slug}/brains/new")
    assert html =~ "New brain"
    assert html =~ "Pick a plan"
    assert html =~ "Starter"
  end

  test "non-admin member is redirected to org dashboard", %{conn: conn} do
    admin = user_fixture()
    member = user_fixture()
    org = org_fixture(creator: admin)
    {:ok, _} = Orgs.add_member(org, member)

    assert {:error, {:redirect, %{to: to}}} =
             live(session_as(conn, member), ~p"/orgs/#{org.slug}/brains/new")

    assert to == "/orgs/#{org.slug}"
  end

  test "non-member is redirected to /", %{conn: conn} do
    org = org_fixture()
    other = user_fixture()

    assert {:error, {:redirect, %{to: "/"}}} =
             live(session_as(conn, other), ~p"/orgs/#{org.slug}/brains/new")
  end
end
