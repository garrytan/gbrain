defmodule GBrainWeb.Workspace.OrgDashboardLiveTest do
  @moduledoc """
  The per-org dashboard at `/workspace/orgs/:org_id` shows the brain
  card grid for that org. Team-management lives at `/orgs/:id/members`
  (covered in `org_members_live_test.exs`).
  """

  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "access control" do
    test "anonymous user can't view any org dashboard", %{conn: conn} do
      org = org_fixture()
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace/orgs/#{org.id}")
    end

    test "non-member sees the not-found page (no org-name leak)", %{conn: conn} do
      other_user = user_fixture()
      org = org_fixture(name: "Acme")

      {:ok, _view, html} = live(session_as(conn, other_user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "find that workspace"
      # Same copy as "doesn't exist" — non-members never learn that
      # the org exists at all.
      refute html =~ "Acme"
    end

    test "missing org renders the not-found page in place", %{conn: conn} do
      user = user_fixture()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/999999")
      assert html =~ "find that workspace"
    end

    test "invalid org id renders the not-found page in place", %{conn: conn} do
      user = user_fixture()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/not-an-id")
      assert html =~ "find that workspace"
    end

    test "member of org A can't view org B (same copy, no presence leak)", %{conn: conn} do
      member_a = user_fixture()
      _org_a = org_fixture(creator: member_a)

      payor_b = user_fixture()
      org_b = org_fixture(creator: payor_b, name: "Other Co")

      {:ok, _view, html} = live(session_as(conn, member_a), ~p"/workspace/orgs/#{org_b.id}")
      # Same copy as the "doesn't exist" case — never reveals that
      # org_b is real and the user just isn't in it.
      assert html =~ "find that workspace"
      refute html =~ "Other Co"
    end
  end

  describe "brain list" do
    test "renders the org name as the page title", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user, name: "Acme Inc")

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "Acme Inc"
    end

    test "shows Launch tiles for both agents and brains when the org has neither", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "Launch Agent"
      assert html =~ "Launch Brain"
      assert html =~ ~s|href="/checkout/harness"|
      assert html =~ ~s|href="/checkout/brain"|
    end

    test "lists brains and links each to its chat page", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org, name: "Brad's brain")

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")

      assert html =~ "Brad&#39;s brain"
      assert html =~ ~s|href="/workspace/harnesses/#{harness.id}/chat"|
      # Grid still exposes the "+ New brain" tile.
      assert html =~ "Launch Agent"
    end

    test "shows the Team link in the header (replaces 'People')", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")
      assert html =~ "Team"
      refute html =~ ">People<"
    end

    test "admin sees the Settings link in the header", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}")
      assert html =~ ~s|href="/workspace/orgs/#{org.id}/settings"|
    end

    test "non-admin members don't see the Settings link", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = GBrain.Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}")
      refute html =~ ~s|href="/workspace/orgs/#{org.id}/settings"|
    end

    test "brand link points to /home (the user IS on the dashboard)", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/orgs/#{org.id}")

      # Brand wordmark anchors to /home. Off the dashboard the brand
      # link points back to /workspace/orgs/:id (covered in the
      # workspace_layout test below); on the dashboard it points
      # outward instead.
      assert html =~ ~r|<a[^>]+href="/home"[^>]*>\s*\n?\s*gbrain|
    end
  end
end
