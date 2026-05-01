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

  describe "header brand link" do
    test "from /members the brand routes back to the org dashboard", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}/members")

      # Off the dashboard, the brand wordmark exits *into* the
      # dashboard — the user's home base inside the org.
      assert html =~ ~r|<a[^>]+href="/workspace/orgs/#{org.id}"[^>]*>\s*\n?\s*gbrain|
      refute html =~ ~r|<a[^>]+href="/home"[^>]*>\s*\n?\s*gbrain|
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

  describe "invite links — admin" do
    test "empty state still surfaces the wizard CTA", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      assert html =~ ~s|href="/workspace/orgs/#{org.id}/members/invite"|
      assert html =~ "New invite link"
    end

    test "lists every active link with its URL + auto-approve summary", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, first} =
        Orgs.create_invite_link(org, admin, %{
          "label" => "first",
          "auto_approve_domain" => "acme.com"
        })

      {:ok, second} = Orgs.create_invite_link(org, admin, %{"label" => "second"})

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      assert html =~ first.token
      assert html =~ second.token
      assert html =~ "Auto-approves @acme.com"
      assert html =~ "Each request needs admin approval"
    end

    test "disabled links don't render on the listing", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin, %{"label" => "old"})
      {:ok, _} = Orgs.disable_invite_link(link, admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      refute html =~ link.token
      refute html =~ "old"
    end

    test "no Disable / Active controls on the listing", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, _link} = Orgs.create_invite_link(org, admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      # Status badges and per-row controls live on the (future) per-link
      # settings page, not on the listing.
      refute html =~ ~s|phx-click="disable-invite-link"|
      refute html =~ ~s|phx-click="enable-invite-link"|
      refute html =~ ">Active<"
      refute html =~ ">Disabled<"
    end

    test "disable-invite-link event still works (raw event, behind future settings page)", %{
      conn: conn
    } do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      render_click(view, "disable-invite-link", %{"id" => to_string(link.id)})

      reloaded = Orgs.get_invite_link(link.id)
      assert reloaded.disabled_at
      assert reloaded.disabled_by_user_id == admin.id
    end

    test "enable-invite-link event still works (raw event, behind future settings page)", %{
      conn: conn
    } do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      {:ok, _} = Orgs.disable_invite_link(link, admin)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      render_click(view, "enable-invite-link", %{"id" => to_string(link.id)})

      assert is_nil(Orgs.get_invite_link(link.id).disabled_at)
    end

    test "admin can't enable a link from a different org via raw event", %{conn: conn} do
      admin_a = user_fixture()
      org_a = org_fixture(creator: admin_a)
      admin_b = user_fixture()
      org_b = org_fixture(creator: admin_b)
      {:ok, link_b} = Orgs.create_invite_link(org_b, admin_b)
      {:ok, _} = Orgs.disable_invite_link(link_b, admin_b)

      {:ok, view, _html} =
        live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}/members")

      render_click(view, "enable-invite-link", %{"id" => to_string(link_b.id)})

      assert Orgs.get_invite_link(link_b.id).disabled_at
    end

    test "admin can't disable a link from a different org via raw event", %{conn: conn} do
      admin_a = user_fixture()
      org_a = org_fixture(creator: admin_a)
      admin_b = user_fixture()
      org_b = org_fixture(creator: admin_b)
      {:ok, link_b} = Orgs.create_invite_link(org_b, admin_b)

      {:ok, view, _html} =
        live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}/members")

      render_click(view, "disable-invite-link", %{"id" => to_string(link_b.id)})

      assert Orgs.get_invite_link(link_b.id).disabled_at == nil
    end
  end

  describe "invite links — non-admin" do
    test "members don't see the invite-link section", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      {:ok, _link} = Orgs.create_invite_link(org, admin, %{"label" => "secret link"})

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/members")
      refute html =~ "Invite links"
      refute html =~ "secret link"
      refute html =~ "Create link"
    end
  end

  describe "pending requests — admin" do
    test "admin sees pending requests with name + email", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(name: "Pat Pending", email: "pat@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      assert html =~ "Pending requests"
      assert html =~ "Pat Pending"
      assert html =~ "pat@example.com"
      assert html =~ "Approve"
      assert html =~ "Deny"
    end

    test "the pending-requests section is hidden when there are none", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")
      refute html =~ "Pending requests"
    end

    test "approve creates membership and clears the row", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(email: "newcomer@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      view |> element("button[phx-click=approve-request]") |> render_click()

      assert Orgs.member?(org, requester)
      assert Orgs.list_pending_requests(org) == []
    end

    test "deny clears the row without creating membership", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(email: "denied@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      view |> element("button[phx-click=deny-request]") |> render_click()

      refute Orgs.member?(org, requester)
      assert Orgs.list_pending_requests(org) == []
    end

    test "admin can't approve a request from a different org via raw event", %{conn: conn} do
      admin_a = user_fixture()
      org_a = org_fixture(creator: admin_a)
      admin_b = user_fixture()
      org_b = org_fixture(creator: admin_b)
      requester_b = user_fixture()
      {:ok, req_b} = Orgs.request_join(org_b, requester_b)

      {:ok, view, _html} =
        live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}/members")

      render_click(view, "approve-request", %{"id" => to_string(req_b.id)})

      refute Orgs.member?(org_b, requester_b)
      assert Orgs.get_join_request(req_b.id).status == :pending
    end

    test "garbage request id doesn't crash", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture()
      {:ok, req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members")

      for bogus <- ["", "not-an-int", "0", "-1", "999999"] do
        render_click(view, "approve-request", %{"id" => bogus})
      end

      assert Orgs.get_join_request(req.id).status == :pending
    end
  end

  describe "pending requests — non-admin" do
    test "members don't see pending requests", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      requester = user_fixture(email: "pending@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/members")
      refute html =~ "Pending requests"
      refute html =~ "pending@example.com"
    end
  end
end
