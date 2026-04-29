defmodule GBrainWeb.Workspace.OrgMembersLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  alias GBrain.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "access control" do
    test "non-member is redirected", %{conn: conn} do
      other_user = user_fixture()
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/"}}} =
               live(session_as(conn, other_user), ~p"/workspace/orgs/#{org.id}/members")
    end

    test "anonymous user is redirected", %{conn: conn} do
      org = org_fixture()
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace/orgs/#{org.id}/members")
    end
  end

  describe "members list" do
    test "lists every member with role + email", %{conn: conn} do
      admin = user_fixture(name: "Admin Alice", email: "admin@example.com")
      org = org_fixture(creator: admin)
      member = user_fixture(name: "Member Mike", email: "mike@example.com")
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")
      assert html =~ "Admin Alice"
      assert html =~ "admin@example.com"
      assert html =~ "Member Mike"
      assert html =~ "mike@example.com"
      assert html =~ "admin"
      assert html =~ "member"
    end

    test "admin sees an Invite people CTA linking to invitations", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")
      assert html =~ "Invite people"
      assert html =~ "/workspace/orgs/#{org.id}/invitations"
    end

    test "non-admin doesn't see the Invite people CTA", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/members")
      refute html =~ "Invite people"
    end
  end

  describe "remove control" do
    # The actual remove-a-member behavior is exercised in
    # OrgMemberConfirmationLiveTest. The members page only renders the
    # entry-point link to that confirmation resource — these tests
    # verify the link is shown to the right people and points at the
    # right URL.

    test "admin sees a Remove link pointing at the confirmation route", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      target = user_fixture(email: "kicked@example.com")
      {:ok, _} = Orgs.add_member(org, target, :member)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      assert html =~ "Remove"
      assert html =~ "/workspace/orgs/#{org.id}/members/#{target.id}/confirmation"
    end

    test "Remove control is not rendered next to the payor", %{conn: conn} do
      admin = user_fixture(email: "owner@example.com")
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")
      # Single membership (the payor), so no Remove control anywhere.
      refute html =~ "Remove"
    end

    test "non-admin doesn't see Remove links", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      target = user_fixture()
      {:ok, _} = Orgs.add_member(org, target, :member)

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/members")
      refute html =~ "Remove"
    end
  end
end
