defmodule GBrainWeb.Workspace.OrgAutoRechargeLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Orgs
  alias GBrain.Repo

  defp session_as(conn, user) do
    sign_in(conn, user)
  end

  describe "access control" do
    test "anonymous is redirected to /", %{conn: conn} do
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/billing/auto-recharge")
    end

    test "non-member is redirected to /workspace", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(
                 session_as(conn, other),
                 ~p"/workspace/orgs/#{org.id}/billing/auto-recharge"
               )
    end

    test "non-admin member is bounced back to the billing overview", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: to}}} =
               live(
                 session_as(conn, member),
                 ~p"/workspace/orgs/#{org.id}/billing/auto-recharge"
               )

      assert to == "/workspace/orgs/#{org.id}/billing"
    end

    test "missing org redirects to /workspace", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(
                 session_as(conn, user),
                 ~p"/workspace/orgs/999999/billing/auto-recharge"
               )
    end
  end

  describe "behavior" do
    setup %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      %{conn: session_as(conn, user), org: org, user: user}
    end

    test "toggle button flips auto_recharge_enabled and persists",
         %{conn: conn, org: org} do
      {:ok, view, _html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/billing/auto-recharge")

      assert render(view) =~ "On — recharge automatically"

      view
      |> element("button[phx-click=toggle_auto_recharge]")
      |> render_click()

      assert render(view) =~ "Off — pause when out"
      assert Repo.get(Orgs.Org, org.id).auto_recharge_enabled == false
    end

    test "threshold form persists a new dollar amount",
         %{conn: conn, org: org} do
      {:ok, view, _html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/billing/auto-recharge")

      view
      |> form("form[phx-submit=update_threshold]", %{threshold_dollars: "50"})
      |> render_submit()

      assert Repo.get(Orgs.Org, org.id).auto_recharge_below_cents == 5000
    end

    test "invalid threshold input shows a flash and doesn't persist",
         %{conn: conn, org: org} do
      original = org.auto_recharge_below_cents

      {:ok, view, _html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/billing/auto-recharge")

      html =
        view
        |> form("form[phx-submit=update_threshold]", %{threshold_dollars: "not-a-number"})
        |> render_submit()

      assert html =~ "whole-dollar amount"
      assert Repo.get(Orgs.Org, org.id).auto_recharge_below_cents == original
    end

    test "back-to-billing breadcrumb is present", %{conn: conn, org: org} do
      {:ok, _view, html} =
        live(conn, ~p"/workspace/orgs/#{org.id}/billing/auto-recharge")

      assert html =~ "Back to billing"
      assert html =~ "/workspace/orgs/#{org.id}/billing"
    end
  end
end
