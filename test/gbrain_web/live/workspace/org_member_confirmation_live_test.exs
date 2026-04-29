defmodule GBrainWeb.Workspace.OrgMemberConfirmationLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      org = org_fixture()
      target = user_fixture()
      {:ok, _} = Orgs.add_member(org, target, :member)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/members/#{target.id}/confirmation")
    end

    test "non-admin member is bounced back to the members page", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      target = user_fixture()
      {:ok, _} = Orgs.add_member(org, target, :member)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 session_as(conn, member),
                 ~p"/workspace/orgs/#{org.id}/members/#{target.id}/confirmation"
               )

      assert path == ~p"/workspace/orgs/#{org.id}/members"
    end

    test "removing yourself is rejected", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 session_as(conn, admin),
                 ~p"/workspace/orgs/#{org.id}/members/#{admin.id}/confirmation"
               )

      assert path == ~p"/workspace/orgs/#{org.id}/members"
    end

    test "removing a non-member redirects with an error", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      stranger = user_fixture()

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 session_as(conn, admin),
                 ~p"/workspace/orgs/#{org.id}/members/#{stranger.id}/confirmation"
               )

      assert path == ~p"/workspace/orgs/#{org.id}/members"
    end
  end

  describe "render" do
    setup %{conn: conn} do
      admin = user_fixture(name: "Admin")
      org = org_fixture(creator: admin, name: "Editorial")
      target = user_fixture(name: "Reporter Pat", email: "pat@example.com")
      {:ok, _} = Orgs.add_member(org, target, :member)
      conn = session_as(conn, admin)
      {:ok, conn: conn, org: org, target: target}
    end

    test "shows the consequences", %{conn: conn, org: org, target: target} do
      {:ok, _lv, html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/members/#{target.id}/confirmation")

      assert html =~ "Remove Reporter Pat?"
      assert html =~ "Reporter Pat loses access to all brains in Editorial"
      assert html =~ "Their chats and history stay"
      assert html =~ "can be re-invited"
    end

    test ":click challenge — Remove button is enabled immediately, no type input", %{
      conn: conn,
      org: org,
      target: target
    } do
      {:ok, _lv, html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/members/#{target.id}/confirmation")

      # No type-the-name input.
      refute html =~ ~s|name="confirmation[confirmation_text]"|

      # Confirm button rendered without `disabled` attribute (Tailwind
      # `disabled:` classes match a bare substring; match the attribute).
      refute html =~ ~r/<button[^>]*\bdisabled(?!:)[^>]*>/
    end
  end

  describe "submit" do
    setup %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      target = user_fixture(email: "kicked@example.com")
      {:ok, _} = Orgs.add_member(org, target, :member)
      conn = session_as(conn, admin)
      {:ok, conn: conn, org: org, target: target}
    end

    test "answer=yes removes the member and redirects", %{
      conn: conn,
      org: org,
      target: target
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/orgs/#{org.id}/members/#{target.id}/confirmation")

      assert {:error, {:redirect, %{to: path}}} =
               lv
               |> form("form", confirmation: %{answer: "yes"})
               |> render_submit()

      assert path == ~p"/workspace/orgs/#{org.id}/members"
      refute Orgs.member?(org, target)
    end

    test "the Cancel link points back to the members page (no submit needed)", %{
      conn: conn,
      org: org,
      target: target
    } do
      # Cancel is rendered as a Link, not a form submit — users never
      # POST `answer=no` from the page. Verify the link target.
      {:ok, _lv, html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/members/#{target.id}/confirmation")

      assert html =~ ~s|href="/workspace/orgs/#{org.id}/members"|
    end
  end
end
