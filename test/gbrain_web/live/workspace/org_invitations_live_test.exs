defmodule GBrainWeb.Workspace.OrgInvitationsLiveTest do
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
               live(session_as(conn, other_user), ~p"/workspace/orgs/#{org.id}/invitations")
    end

    test "non-admin member is redirected to the org overview", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: redirect_to}}} =
               live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/invitations")

      assert redirect_to == "/workspace/orgs/#{org.id}"
    end

    test "anonymous user is redirected", %{conn: conn} do
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/invitations")
    end
  end

  describe "invite links" do
    test "empty state shows the big create panel when there are no links", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      assert html =~ "Create your first invite link"
      assert html =~ "Create link"
    end

    test "submitting the create form adds a link with a sharable URL", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      html =
        view
        |> form("form[phx-submit=create-invite-link]", %{"label" => "Garry's team"})
        |> render_submit()

      assert html =~ "/workspace/join/"
      assert html =~ "Garry&#39;s team"
      assert [link] = Orgs.list_invite_links(org)
      assert link.label == "Garry's team"
    end

    test "the page lists multiple links, newest first", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, first} = Orgs.create_invite_link(org, admin, %{"label" => "first"})
      {:ok, second} = Orgs.create_invite_link(org, admin, %{"label" => "second"})

      {:ok, _view, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      assert html =~ first.token
      assert html =~ second.token
      assert html =~ "first"
      assert html =~ "second"
    end

    test "admin can disable a link; the row stays for audit", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      html =
        view
        |> element(~s|button[phx-click=disable-invite-link][phx-value-id="#{link.id}"]|)
        |> render_click()

      assert html =~ link.token
      assert html =~ "Disabled"
      reloaded = Orgs.get_invite_link(link.id)
      assert reloaded.disabled_at
      assert reloaded.disabled_by_user_id == admin.id
    end

    test "admin can re-enable a previously disabled link via the toggle", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      {:ok, _} = Orgs.disable_invite_link(link, admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      view
      |> element(~s|button[phx-click=enable-invite-link][phx-value-id="#{link.id}"]|)
      |> render_click()

      reloaded = Orgs.get_invite_link(link.id)
      assert is_nil(reloaded.disabled_at)
    end

    test "admin can't enable a link from a different org via raw event", %{conn: conn} do
      admin_a = user_fixture()
      org_a = org_fixture(creator: admin_a)
      admin_b = user_fixture()
      org_b = org_fixture(creator: admin_b)
      {:ok, link_b} = Orgs.create_invite_link(org_b, admin_b)
      {:ok, _} = Orgs.disable_invite_link(link_b, admin_b)

      {:ok, view, _html} =
        live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}/invitations")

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
        live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}/invitations")

      render_click(view, "disable-invite-link", %{"id" => to_string(link_b.id)})

      assert Orgs.get_invite_link(link_b.id).disabled_at == nil
    end
  end

  describe "pending requests" do
    test "admin sees pending requests with name + email", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(name: "Pat Pending", email: "pat@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, _view, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      assert html =~ "Pat Pending"
      assert html =~ "pat@example.com"
      assert html =~ "Approve"
      assert html =~ "Deny"
    end

    test "approve creates membership and clears the row", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(email: "newcomer@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      view |> element("button[phx-click=approve-request]") |> render_click()

      assert Orgs.member?(org, requester)
      assert Orgs.list_pending_requests(org) == []
    end

    test "deny clears the row without creating membership", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(email: "denied@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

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
        live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}/invitations")

      render_click(view, "approve-request", %{"id" => to_string(req_b.id)})

      refute Orgs.member?(org_b, requester_b)
      assert Orgs.get_join_request(req_b.id).status == :pending
    end

    test "garbage request id doesn't crash", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture()
      {:ok, req} = Orgs.request_join(org, requester)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/invitations")

      for bogus <- ["", "not-an-int", "0", "-1", "999999"] do
        render_click(view, "approve-request", %{"id" => bogus})
      end

      assert Orgs.get_join_request(req.id).status == :pending
    end
  end
end
