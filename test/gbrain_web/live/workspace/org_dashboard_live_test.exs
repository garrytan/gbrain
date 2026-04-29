defmodule GBrainWeb.Workspace.OrgDashboardLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  alias GBrain.Orgs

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

  describe "members section" do
    test "lists each member with their role", %{conn: conn} do
      admin = user_fixture(name: "Admin Alice", email: "admin@example.com")
      org = org_fixture(creator: admin)
      member = user_fixture(name: "Member Mike", email: "mike@example.com")
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "Admin Alice"
      assert html =~ "Member Mike"
      assert html =~ "admin"
      assert html =~ "member"
    end
  end

  describe "admin: invite link & join requests" do
    test "non-admin doesn't see admin sections", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}")
      refute html =~ "Pending join requests"
      refute html =~ "Invite link"
    end

    test "admin can generate an invite link", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "Generate invite link"

      html = view |> element("button", "Generate invite link") |> render_click()
      assert html =~ "/workspace/join/"

      reloaded = Orgs.get(org.id)
      assert is_binary(reloaded.invite_token)
    end

    test "admin can rotate the invite link", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, org} = Orgs.rotate_invite_token(org, admin)
      first_token = org.invite_token

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      view |> element("button", "Rotate") |> render_click()

      reloaded = Orgs.get(org.id)
      refute reloaded.invite_token == first_token
    end

    test "admin sees pending requests with name and email", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(name: "Pat Pending", email: "pat@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "Pat Pending"
      assert html =~ "pat@example.com"
      assert html =~ "Approve"
      assert html =~ "Deny"
    end

    test "admin can approve a pending request", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(email: "newcomer@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      view |> element("button[phx-click=approve-request]") |> render_click()

      assert Orgs.member?(org, requester)
      assert Orgs.list_pending_requests(org) == []
    end

    test "admin can deny a pending request", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture(email: "denied@example.com")
      {:ok, _req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      view |> element("button[phx-click=deny-request]") |> render_click()

      refute Orgs.member?(org, requester)
      assert Orgs.list_pending_requests(org) == []
    end
  end

  describe "authorization — malicious paths" do
    # Buttons aren't rendered for non-admins, but anyone with the LV
    # connection can synthesize a phx-click event from the browser
    # console. These tests prove the server rejects those attempts.

    test "non-admin member can't approve via raw render_click", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      requester = user_fixture(email: "newcomer@example.com")
      {:ok, req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}")
      render_click(view, "approve-request", %{"id" => to_string(req.id)})

      refute Orgs.member?(org, requester)
      reloaded = Orgs.get_join_request(req.id)
      assert reloaded.status == :pending
      assert reloaded.decided_by_user_id == nil
    end

    test "non-admin member can't deny via raw render_click", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      requester = user_fixture()
      {:ok, req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}")
      render_click(view, "deny-request", %{"id" => to_string(req.id)})

      assert Orgs.get_join_request(req.id).status == :pending
    end

    test "non-admin member can't rotate the invite token via raw render_click", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      {:ok, org} = Orgs.rotate_invite_token(org, admin)
      original_token = org.invite_token

      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, view, _html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}")
      render_click(view, "rotate-invite-token", %{})

      assert Orgs.get(org.id).invite_token == original_token
    end

    test "admin can't approve a request belonging to a *different* org", %{conn: conn} do
      # Admin of org A, looking at org A's dashboard, tries to push an
      # event with the id of a request that belongs to org B. The
      # handler must refuse, and B's request must remain pending.
      admin_a = user_fixture()
      org_a = org_fixture(creator: admin_a)

      admin_b = user_fixture()
      org_b = org_fixture(creator: admin_b)
      requester_b = user_fixture(email: "wants-into-b@example.com")
      {:ok, req_b} = Orgs.request_join(org_b, requester_b)

      {:ok, view, _html} = live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}")
      render_click(view, "approve-request", %{"id" => to_string(req_b.id)})

      refute Orgs.member?(org_b, requester_b)
      assert Orgs.get_join_request(req_b.id).status == :pending
    end

    test "admin can't deny a request belonging to a different org", %{conn: conn} do
      admin_a = user_fixture()
      org_a = org_fixture(creator: admin_a)

      admin_b = user_fixture()
      org_b = org_fixture(creator: admin_b)
      requester_b = user_fixture()
      {:ok, req_b} = Orgs.request_join(org_b, requester_b)

      {:ok, view, _html} = live(session_as(conn, admin_a), ~p"/workspace/orgs/#{org_a.id}")
      render_click(view, "deny-request", %{"id" => to_string(req_b.id)})

      assert Orgs.get_join_request(req_b.id).status == :pending
    end

    test "garbage request id is rejected without crashing", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture()
      {:ok, req} = Orgs.request_join(org, requester)

      {:ok, view, _html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")

      for bogus <- ["", "not-an-int", "0", "-1", "999999"] do
        render_click(view, "approve-request", %{"id" => bogus})
      end

      # The real, valid request is still pending — no garbage id resolved
      # to it or otherwise corrupted state.
      assert Orgs.get_join_request(req.id).status == :pending
    end
  end

  describe "cross-org isolation" do
    test "member of org A can't view org B", %{conn: conn} do
      member_a = user_fixture()
      _org_a = org_fixture(creator: member_a)

      payor_b = user_fixture()
      org_b = org_fixture(creator: payor_b, name: "Other Co")

      assert {:error, {:redirect, %{to: "/"}}} =
               live(session_as(conn, member_a), ~p"/workspace/orgs/#{org_b.id}")
    end

    test "anonymous user can't view any org dashboard", %{conn: conn} do
      org = org_fixture()
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace/orgs/#{org.id}")
    end
  end
end
