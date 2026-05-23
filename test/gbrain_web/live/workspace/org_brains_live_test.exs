defmodule GBrainWeb.Workspace.OrgBrainsLiveTest do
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
               live(conn, ~p"/workspace/orgs/#{org.id}/settings/brains")
    end

    test "non-member is redirected to /workspace", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/orgs/#{org.id}/settings/brains")
    end

    test "non-admin member is bounced back to the org dashboard", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: to}}} =
               live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/settings/brains")

      assert to == "/workspace/orgs/#{org.id}"
    end
  end

  describe "empty state" do
    test "renders the empty state + add-brain link when the org has no brains",
         %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      {:ok, _view, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/settings/brains")

      assert html =~ "No brains in this workspace yet"
      assert html =~ "+ Add a brain"
      assert html =~ "/checkout/harness"
    end
  end
end
