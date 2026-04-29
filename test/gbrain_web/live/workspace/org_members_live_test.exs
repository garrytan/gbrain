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

  describe "remove member" do
    test "admin can remove a regular member", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      target = user_fixture(email: "kicked@example.com")
      {:ok, _} = Orgs.add_member(org, target, :member)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")
      render_click(view, "remove-member", %{"user_id" => to_string(target.id)})

      refute Orgs.member?(org, target)
    end

    test "Remove control is not rendered next to the payor", %{conn: conn} do
      admin = user_fixture(email: "owner@example.com")
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")
      # Single membership (the payor), so no Remove button anywhere.
      refute html =~ "Remove"
    end

    test "server refuses to remove the payor even via raw event", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      _other = user_fixture() |> tap(&Orgs.add_member(org, &1, :member))

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")
      render_click(view, "remove-member", %{"user_id" => to_string(admin.id)})

      assert Orgs.member?(org, admin)
    end

    test "non-admin can't remove anyone via raw event", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      target = user_fixture()
      {:ok, _} = Orgs.add_member(org, target, :member)

      {:ok, view, _html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/members")
      render_click(view, "remove-member", %{"user_id" => to_string(target.id)})

      assert Orgs.member?(org, target)
    end

    test "garbage user_id doesn't crash", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      for bogus <- ["", "not-an-int", "0", "-1", "999999"] do
        render_click(view, "remove-member", %{"user_id" => bogus})
      end

      # Admin still in the org.
      assert Orgs.member?(org, admin)
    end
  end
end
