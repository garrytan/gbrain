defmodule GBrainWeb.Ministry.OrgBillingLiveTest do
  @moduledoc """
  Auth + render coverage for the operator-side per-org billing view.
  Mirrors the workspace billing LV test's shape; the difference is
  this view is admin-only and read-only (no mutating actions).
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Credits
  alias GBrain.Credits.AllowancePeriod
  alias GBrain.Harnesses
  alias GBrain.Repo

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    Application.put_env(:gbrain, :admin_emails, ["admin@overton.xyz"])

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :admin_emails, prior),
        else: Application.delete_env(:gbrain, :admin_emails)
    end)

    :ok
  end

  defp signed_in(conn, user_id) do
    Plug.Test.init_test_session(conn, %{"user_id" => user_id})
  end

  describe "auth" do
    test "anonymous gets 404 (admin section is invisible)", %{conn: conn} do
      org = org_fixture()
      conn = get(conn, ~p"/ministry/orgs/#{org.id}/billing")
      assert conn.status == 404
    end

    test "non-admin signed-in user gets 404", %{conn: conn} do
      user = user_fixture(email: "stranger@example.com")
      org = org_fixture()

      conn = get(signed_in(conn, user.id), ~p"/ministry/orgs/#{org.id}/billing")
      assert conn.status == 404
    end

    test "unknown org id redirects to /ministry", %{conn: conn} do
      admin = user_fixture(email: "admin@overton.xyz")

      assert {:error, {:redirect, %{to: "/ministry"}}} =
               live(signed_in(conn, admin.id), ~p"/ministry/orgs/999999/billing")
    end
  end

  describe "render — operator-only data" do
    setup %{conn: conn} do
      admin = user_fixture(email: "admin@overton.xyz")
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_test", "explorer")
      %{conn: signed_in(conn, admin.id), org: org, harness: harness}
    end

    test "renders without crashing for a brand-new org", %{conn: conn, org: org} do
      {:ok, _view, html} = live(conn, ~p"/ministry/orgs/#{org.id}/billing")
      assert html =~ org.name
    end

    test "shows the raw credit_transactions ledger including idempotency_key + source",
         %{conn: conn, org: org} do
      {:ok, _} =
        Credits.add_customer_credits(org.id, %{
          kind: "admin_grant",
          amount_cents: 2500,
          source: "ministry",
          idempotency_key: "ministry_grant:test:1234",
          metadata: %{"note" => "test grant"}
        })

      {:ok, _view, html} = live(conn, ~p"/ministry/orgs/#{org.id}/billing")

      assert html =~ "admin_grant"
      assert html =~ "ministry"
      # Operator view shows raw idempotency_key (the customer view doesn't)
      assert html =~ "ministry_grant:test:1234"
    end

    test "shows allowance periods for the org's brains",
         %{conn: conn, org: org, harness: harness} do
      ent = Repo.get_by!(GBrain.Harnesses.Entitlement, harness_id: harness.id)
      now = DateTime.utc_now()

      {:ok, _period} =
        %AllowancePeriod{}
        |> AllowancePeriod.changeset(%{
          entitlement_id: ent.id,
          period_start_at: now,
          period_end_at: DateTime.add(now, 30 * 86400, :second),
          allowance_cents: 10_000,
          consumed_cents: 1234,
          stripe_invoice_id: "in_test_period"
        })
        |> Repo.insert()

      {:ok, _view, html} = live(conn, ~p"/ministry/orgs/#{org.id}/billing")

      # Allowance + consumed surface as raw cents-or-dollars somewhere on the page.
      assert html =~ "12.34" or html =~ "1234",
             "expected consumed_cents (1234) to appear on the page"
    end

    test "credit_frozen + fraud_hold_until surface raw on the operator view",
         %{conn: conn, org: org} do
      future = DateTime.utc_now() |> DateTime.add(48 * 60 * 60, :second)

      org
      |> Ecto.Changeset.change(
        credit_frozen: true,
        credit_frozen_reason: "stripe_dispute:dp_xxx",
        fraud_hold_until: future
      )
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/ministry/orgs/#{org.id}/billing")

      assert html =~ "stripe_dispute:dp_xxx"
    end
  end
end
