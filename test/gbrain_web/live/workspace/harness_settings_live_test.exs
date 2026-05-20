defmodule GBrainWeb.Workspace.HarnessSettingsLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrain.Harnesses
  alias GBrain.Orgs.Membership
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp admin_user(org), do: Accounts.get_user(org.payor_user_id)

  defp member_user!(org) do
    user = user_fixture()

    %{org_id: org.id, user_id: user.id, role: :member}
    |> Membership.changeset()
    |> Repo.insert!()

    user
  end

  describe "auth" do
    test "anonymous visit redirects home", %{conn: conn} do
      harness = harness_fixture(org_fixture())

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")
    end

    test "non-admin member is bounced to org dashboard with flash", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)
      member = member_user!(org)

      assert {:error, {:redirect, %{to: path}}} =
               live(session_as(conn, member), ~p"/workspace/harnesses/#{harness.id}/settings")

      assert path == ~p"/workspace/orgs/#{org.id}"
    end
  end

  describe "rename" do
    setup %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org, %{name: "First Brain"})
      conn = session_as(conn, admin_user(org))
      {:ok, conn: conn, org: org, harness: harness}
    end

    test "renders the current name pre-filled in the form", %{conn: conn, harness: harness} do
      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")
      assert html =~ ~s|value="First Brain"|
    end

    test "submitting a new name persists it and updates the page title", %{
      conn: conn,
      harness: harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      html =
        lv
        |> form("form", harness: %{name: "Second Brain"})
        |> render_submit()

      assert html =~ "Second Brain"
      assert Harnesses.get(harness.id).name == "Second Brain"
    end

    test "submitting an empty name surfaces a validation error and doesn't persist", %{
      conn: conn,
      harness: harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      html =
        lv
        |> form("form", harness: %{name: ""})
        |> render_submit()

      assert html =~ "can&#39;t be blank"
      assert Harnesses.get(harness.id).name == "First Brain"
    end
  end

  describe "danger zone" do
    test "links to the destroy confirmation route", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)
      conn = session_as(conn, admin_user(org))

      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      assert html =~
               "/workspace/harnesses/#{harness.id}/confirmation?intent=destroy"

      assert html =~ "Delete agent"
    end
  end

  describe "billing section" do
    # The Billing section is the per-brain bill: what plan, monthly
    # cost, this period's inference budget, org-level credit balance
    # + a link out to the org billing page for history / top-ups.
    # Per `feedback_billing_calm_not_anxious.md`, this is the only
    # place per-brain billing info appears — no nav badges, no
    # persistent banners.

    setup %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)
      conn = session_as(conn, admin_user(org))
      {:ok, conn: conn, org: org, harness: harness}
    end

    test "shows plan name + monthly cost for a platform brain", %{
      conn: conn,
      org: org,
      harness: harness
    } do
      # Stamp an explorer-plan entitlement so the page can render
      # the platform-plan branch with a real plan.
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_test", "explorer")

      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")
      explorer = GBrain.Plans.get("explorer")

      assert html =~ "Billing"
      assert html =~ explorer.name
      # Monthly cost rendered as $NN.CC
      assert html =~ "$#{div(explorer.stripe.price_cents, 100)}"

      # Link out to the org billing page is present.
      assert html =~ "/workspace/orgs/#{org.id}/billing"
    end

    test "renders the BYOK section (provider links, no allowance numbers)", %{
      conn: conn,
      org: org,
      harness: harness
    } do
      # BYOK brains without a customer key on file get bounced to the
      # setup-key wizard by `CustomerKeyGateMount`. Attach a key so the
      # Settings page actually renders.
      {:ok, _} =
        GBrain.Inference.Keys.set_customer_key(
          admin_user(org),
          :anthropic,
          "sk-ant-test-byok-#{System.unique_integer([:positive])}",
          validator: fn _, _ -> :ok end
        )

      {:ok, _} = Harnesses.record_entitlement(harness, nil, "bring-your-own-key")

      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      assert html =~ "console.anthropic.com"
      assert html =~ "platform.openai.com"
      # BYOK never shows allowance numbers — we don't track them.
      refute html =~ "Budget this period"
      refute html =~ "remaining of"
    end

    test "platform brain with no current period shows the 'no budget yet' fallback", %{
      conn: conn,
      harness: harness
    } do
      # Entitlement exists with allowance_cents stamped, but no
      # AllowancePeriod yet (the missing-period state Brad's harness
      # 47 hit before the manual mint). The page must still render —
      # not crash on nil — and tell the user the budget isn't configured
      # for this period.
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_no_period", "explorer")

      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      assert html =~ "No budget configured for this period"
      refute html =~ "remaining of"
    end

    test "legacy entitlement with nil plan_id falls back to explorer", %{
      conn: conn,
      harness: harness
    } do
      # Mirrors the production legacy state (ent 1 with paid Stripe
      # sub but nil plan_id, predates the `plan_id` column). The
      # `validate_plan_id_when_paid/1` invariant on the changeset
      # blocks creating this shape going forward, so seed it via a
      # direct Repo insert that bypasses the changeset.
      %GBrain.Harnesses.Entitlement{
        harness_id: harness.id,
        stripe_subscription_id: "sub_legacy",
        plan_id: nil,
        allowance_cents: nil
      }
      |> GBrain.Repo.insert!()

      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")
      explorer = GBrain.Plans.get("explorer")

      assert html =~ "Billing"
      assert html =~ explorer.name
    end
  end
end
