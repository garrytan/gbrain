defmodule GBrainWeb.Workspace.OrgSettingsLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  alias GBrain.Orgs

  defp session_as(conn, user) do
    sign_in(conn, user)
  end

  describe "access control" do
    test "anonymous user is redirected to /", %{conn: conn} do
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/settings")
    end

    test "non-member is redirected to /workspace", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/orgs/#{org.id}/settings")
    end

    test "non-admin member is bounced back to the org dashboard", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: to}}} =
               live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/settings")

      assert to == "/workspace/orgs/#{org.id}"
    end

    test "missing org redirects to /workspace", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), ~p"/workspace/orgs/999999/settings")
    end

    test "admin can view the settings page", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin, name: "Acme Inc")

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/settings")
      assert html =~ "Settings"
      assert html =~ "Acme Inc"
    end
  end

  describe "settings hub" do
    test "renders the vitals strip (brain count, member count, since)", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/settings")

      # The hero shows three vital stats. Member count is 2 here
      # (admin + the added member); brain count is 0 in the fixture.
      assert html =~ "Brains"
      assert html =~ "Members"
      assert html =~ "Since"
      # Strftime month abbrev for the "Since" stat, e.g. "May 2026"
      assert html =~ Calendar.strftime(org.inserted_at, "%b %Y")
    end

    test "links out to per-resource pages via cards", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/settings")

      # Every management surface is reachable from the cards grid.
      # The rename form has its own page now (matches the
      # /workspace/account/profile pattern). The Brains card lands
      # on the management-list view, not the chat dashboard.
      assert html =~ "/workspace/orgs/#{org.id}/settings/brains"
      assert html =~ "/workspace/orgs/#{org.id}/members"
      assert html =~ "/workspace/orgs/#{org.id}/billing"
      assert html =~ "/workspace/orgs/#{org.id}/settings/rename"
      assert html =~ "/workspace/account/api-key"
    end

    test "no inline rename form — that lives at /settings/rename", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/settings")

      refute html =~ ~s|phx-submit="rename"|
    end
  end
end
