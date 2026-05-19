defmodule GBrainWeb.Workspace.OrgBillingLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Orgs
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "access control" do
    test "anonymous user is redirected to /", %{conn: conn} do
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/billing")
    end

    test "non-member is redirected to /workspace", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/orgs/#{org.id}/billing")
    end

    test "member (not admin) can still view billing", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      {:ok, _view, html} = live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/billing")

      assert html =~ "Billing"
    end
  end

  describe "rendered content" do
    setup %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      %{conn: session_as(conn, user), org: org, user: user}
    end

    test "shows the credit balance in dollars (customer-facing copy, no internal jargon)",
         %{conn: conn, org: org} do
      org |> Ecto.Changeset.change(customer_credits_cents: 3550) |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/orgs/#{org.id}/billing")

      assert html =~ "$35.50"
      # Internal jargon scrub
      refute html =~ "customer_credits"
      refute html =~ "allowance_period"
      refute html =~ "mothership"
    end

    test "credit-pack form posts to /checkout/credit-pack", %{conn: conn, org: org} do
      {:ok, _view, html} = live(conn, ~p"/workspace/orgs/#{org.id}/billing")

      assert html =~ ~s|action="/checkout/credit-pack"|
      assert html =~ "Add $100 credits"
    end

    test "auto-recharge button reflects current state and toggles on click",
         %{conn: conn, org: org} do
      {:ok, view, _html} = live(conn, ~p"/workspace/orgs/#{org.id}/billing")

      assert render(view) =~ "On — recharge automatically"

      view |> element("button[phx-click=toggle_auto_recharge]") |> render_click()

      assert render(view) =~ "Off — pause when out"
      reloaded = Repo.get(Orgs.Org, org.id)
      assert reloaded.auto_recharge_enabled == false
    end

    test "threshold form persists a new dollar amount", %{conn: conn, org: org} do
      {:ok, view, _html} = live(conn, ~p"/workspace/orgs/#{org.id}/billing")

      view
      |> form("form[phx-submit=update_threshold]", %{threshold_dollars: "50"})
      |> render_submit()

      reloaded = Repo.get(Orgs.Org, org.id)
      assert reloaded.auto_recharge_below_cents == 5000
    end

    test "credit_frozen shows the support-contact line", %{conn: conn, org: org} do
      org
      |> Ecto.Changeset.change(credit_frozen: true, credit_frozen_reason: "stripe_dispute:dp_x")
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/orgs/#{org.id}/billing")

      assert html =~ "paused on this workspace"
      assert html =~ "Contact support"
    end
  end
end
