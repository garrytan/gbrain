defmodule GBrainWeb.Workspace.OrgRenameLiveTest do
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
               live(conn, ~p"/workspace/orgs/#{org.id}/settings/rename")
    end

    test "non-member is redirected to /workspace", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/orgs/#{org.id}/settings/rename")
    end

    test "non-admin member is bounced back to the org dashboard", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: to}}} =
               live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/settings/rename")

      assert to == "/workspace/orgs/#{org.id}"
    end
  end

  describe "rename" do
    setup %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin, name: "Old Name")
      {:ok, conn: session_as(conn, admin), admin: admin, org: org}
    end

    test "renames the org + redirects back to settings", %{conn: conn, org: org} do
      {:ok, view, _html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/settings/rename")

      # Submitting renames and redirects to the settings hub.
      assert {:error, {:redirect, %{to: to}}} =
               view
               |> form("form", org: %{name: "New Name"})
               |> render_submit()

      assert to == "/workspace/orgs/#{org.id}/settings"
      assert Orgs.get(org.id).name == "New Name"
    end

    test "blank name is rejected", %{conn: conn, org: org} do
      {:ok, view, _html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/settings/rename")

      html =
        view
        |> form("form", org: %{name: ""})
        |> render_submit()

      assert html =~ "can&#39;t be blank"
      assert Orgs.get(org.id).name == "Old Name"
    end
  end
end
