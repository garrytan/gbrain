defmodule GBrainWeb.Workspace.OrgSettingsLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  alias GBrain.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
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

  describe "rename" do
    setup %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin, name: "Old Name")
      {:ok, conn: session_as(conn, admin), admin: admin, org: org}
    end

    test "renames the org and shows a flash", %{conn: conn, org: org} do
      {:ok, view, _html} = live(conn, ~p"/workspace/orgs/#{org.id}/settings")

      html =
        view
        |> form("form", org: %{name: "New Name"})
        |> render_submit()

      assert html =~ "New Name"
      assert Orgs.get(org.id).name == "New Name"
    end

    test "blank name is rejected", %{conn: conn, org: org} do
      {:ok, view, _html} = live(conn, ~p"/workspace/orgs/#{org.id}/settings")

      html =
        view
        |> form("form", org: %{name: ""})
        |> render_submit()

      # Inline error renders.
      assert html =~ "can&#39;t be blank"
      # Persisted name unchanged.
      assert Orgs.get(org.id).name == "Old Name"
    end
  end

  describe "details" do
    test "shows member count and creation date", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/settings")
      assert html =~ "2 members"
      assert html =~ Calendar.strftime(org.inserted_at, "%B %-d, %Y")
    end
  end
end
