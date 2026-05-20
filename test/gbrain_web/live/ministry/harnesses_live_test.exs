defmodule GBrainWeb.Ministry.HarnessesLiveTest do
  @moduledoc """
  Smoke test the `/ministry/harnesses` table — specifically the
  PLAN column added so paid vs BYOK vs legacy-nil shapes are
  visible at a glance.
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses

  setup %{conn: conn} do
    user = user_fixture()
    Application.put_env(:gbrain, :admin_emails, [user.email])

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, user.id)

    on_exit(fn -> Application.delete_env(:gbrain, :admin_emails) end)

    %{conn: conn}
  end

  describe "PLAN column" do
    test "renders Explorer for an explorer entitlement", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org, %{name: "alpha"})
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_test", "explorer")

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses")

      assert html =~ "alpha"
      assert html =~ "Explorer"
    end

    test "renders BYOK for a bring-your-own-key entitlement", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org, %{name: "byok-brain"})
      {:ok, _} = Harnesses.record_entitlement(harness, nil, "bring-your-own-key")

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses")

      assert html =~ "byok-brain"
      assert html =~ "BYOK"
      # Should NOT show the long "bring-your-own-key" string in the
      # PLAN column — that's the whole reason for the short label.
      refute html =~ "bring-your-own-key"
    end

    test "renders — for a harness with no entitlement (pending provision)", %{conn: conn} do
      org = org_fixture()
      _harness = harness_fixture(org, %{name: "pending-brain"})

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses")

      assert html =~ "pending-brain"
      assert html =~ "—"
    end

    test "renders the plan_id verbatim if it doesn't resolve to a known plan", %{conn: conn} do
      # Defensive: if someone stamps an entitlement with a removed
      # plan_id, the column should still render something useful
      # (the raw plan_id) rather than crashing.
      org = org_fixture()
      harness = harness_fixture(org, %{name: "mystery"})

      ent = %GBrain.Harnesses.Entitlement{harness_id: harness.id, plan_id: "ghost-tier"}
      GBrain.Repo.insert!(ent)

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses")

      assert html =~ "ghost-tier"
    end
  end
end
