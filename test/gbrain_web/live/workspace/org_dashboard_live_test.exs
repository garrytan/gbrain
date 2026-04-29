defmodule GBrainWeb.Workspace.OrgDashboardLiveTest do
  @moduledoc """
  The org overview is now a 3-card landing page. Detail-page coverage
  (members + invitations) lives in the matching `_test.exs` files for
  those LVs.
  """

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

    test "anonymous user can't view any org dashboard", %{conn: conn} do
      org = org_fixture()
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace/orgs/#{org.id}")
    end

    test "member of org A can't view org B", %{conn: conn} do
      member_a = user_fixture()
      _org_a = org_fixture(creator: member_a)

      payor_b = user_fixture()
      org_b = org_fixture(creator: payor_b, name: "Other Co")

      assert {:error, {:redirect, %{to: "/"}}} =
               live(session_as(conn, member_a), ~p"/workspace/orgs/#{org_b.id}")
    end
  end

  describe "overview cards" do
    test "renders the org name as the page title", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user, name: "Acme Inc")

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "Acme Inc"
    end

    test "shows three cards: Brains, Members, Invitations", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")

      assert html =~ "Brains"
      assert html =~ "Members"
      assert html =~ "Invitations"
    end

    test "Brains card links to /workspace", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ ~s|href="/workspace"|
    end

    test "Members card links to the members detail page", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "/workspace/orgs/#{org.id}/members"
    end

    test "Invitations card links to the invitations detail page", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "/workspace/orgs/#{org.id}/invitations"
    end

    test "shows pending request count to admins", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      requester = user_fixture()
      {:ok, _} = Orgs.request_join(org, requester)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "1 person waiting to join"
    end

    test "non-admin members see no pending count", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      requester = user_fixture()
      {:ok, _} = Orgs.request_join(org, requester)

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}")
      refute html =~ "1 person waiting to join"
      assert html =~ "Admins manage invitations"
    end
  end
end
