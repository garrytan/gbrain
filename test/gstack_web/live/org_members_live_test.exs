defmodule GStackWeb.OrgMembersLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "lists existing members and shows the invite form for admins", %{conn: conn} do
    admin = user_fixture()
    org = org_fixture(creator: admin)

    {:ok, _view, html} = live(session_as(conn, admin), ~p"/orgs/#{org.slug}/members")
    assert html =~ "Members"
    assert html =~ "Add a member"
    assert html =~ admin.email
  end

  test "regular member sees the list but no invite form", %{conn: conn} do
    admin = user_fixture()
    member = user_fixture()
    org = org_fixture(creator: admin)
    {:ok, _} = Orgs.add_member(org, member)

    {:ok, _view, html} = live(session_as(conn, member), ~p"/orgs/#{org.slug}/members")
    assert html =~ "Members"
    refute html =~ "Add a member"
  end

  test "admin can invite an existing user by email", %{conn: conn} do
    admin = user_fixture()
    invitee = user_fixture(email: "invitee@example.com")
    org = org_fixture(creator: admin)

    {:ok, view, _} = live(session_as(conn, admin), ~p"/orgs/#{org.slug}/members")

    html =
      view
      |> form("form[phx-submit='invite']", email: "invitee@example.com")
      |> render_submit()

    assert html =~ "invitee@example.com"
    assert Orgs.member?(org, invitee)
  end

  test "inviting an unknown email shows a friendly error", %{conn: conn} do
    admin = user_fixture()
    org = org_fixture(creator: admin)

    {:ok, view, _} = live(session_as(conn, admin), ~p"/orgs/#{org.slug}/members")

    html =
      view
      |> form("form[phx-submit='invite']", email: "ghost@nowhere.test")
      |> render_submit()

    assert html =~ "No user with that email"
  end

  test "non-member is redirected", %{conn: conn} do
    org = org_fixture()
    other_user = user_fixture()

    assert {:error, {:redirect, %{to: "/"}}} =
             live(session_as(conn, other_user), ~p"/orgs/#{org.slug}/members")
  end
end
