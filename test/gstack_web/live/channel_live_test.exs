defmodule GStackWeb.ChannelLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.{Accounts, Tenants}
  alias GStackWeb.Plugs.CurrentTenant

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp session_as(conn, tenant, extra \\ %{}) do
    conn
    |> Plug.Test.init_test_session(extra)
    |> CurrentTenant.put_current_tenant(tenant)
  end

  defp profile(sub, email), do: %{sub: sub, email: email, name: "User", picture: nil}

  test "redirects to / without a current tenant", %{conn: conn} do
    assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/channels/gmail")
  end

  describe "Gmail channel (Google provider, real OAuth)" do
    test "shows the Connect Gmail prompt when no Google identities are linked", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "conn-me", status: :ready_for_onboarding})
      conn = session_as(conn, tenant)

      {:ok, _view, html} = live(conn, ~p"/channels/gmail")
      assert html =~ "Connect Gmail"
      assert html =~ "So your brain can read what you read"
      assert html =~ "Read-only access"
    end

    test "Connect button links to the real Google OAuth flow", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "oauth-link", status: :ready_for_onboarding})
      conn = session_as(conn, tenant)

      {:ok, _view, html} = live(conn, ~p"/channels/gmail")
      assert html =~ ~s(href="/auth/google)
    end

    test "shows the per-channel privacy block for Gmail", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "privacy-gmail", status: :ready_for_onboarding})
      conn = session_as(conn, tenant)

      {:ok, _view, html} = live(conn, ~p"/channels/gmail")
      assert html =~ "What this means for your data"
      assert html =~ "gmail.readonly"
      assert html =~ "not a shared"
      assert html =~ ~s(href="/privacy")
    end

    test "when a Google identity is linked, shows 'is listening' and linked email", %{conn: conn} do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, profile("s1", "jamison@overton.xyz"), @tokens)
      tenant = tenant_fixture(%{slug: "listening", status: :ready_for_onboarding, user_id: user.id})

      conn = session_as(conn, tenant, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/channels/gmail")

      assert html =~ "Gmail is"
      assert html =~ "listening"
      assert html =~ "jamison@overton.xyz"
      assert html =~ "1 account"
    end

    test "shows multiple linked Gmails with Add another + Manage accounts", %{conn: conn} do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)
      {:ok, _} = Accounts.link_oauth_identity(user, :google, profile("s2", "two@example.com"), @tokens)
      tenant = tenant_fixture(%{slug: "two-accts", status: :ready_for_onboarding, user_id: user.id})

      conn = session_as(conn, tenant, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/channels/gmail")

      assert html =~ "one@example.com"
      assert html =~ "two@example.com"
      assert html =~ "2 accounts"
      assert html =~ "Add another Gmail"
      assert html =~ "/auth/google?link=true"
      assert html =~ "Manage accounts"
      assert html =~ "/account"
    end
  end

  describe "Non-Google channels (stub connect/disconnect)" do
    test "shows the per-channel privacy block for Slack", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "privacy-slack", status: :ready_for_onboarding})
      conn = session_as(conn, tenant)

      {:ok, _view, html} = live(conn, ~p"/channels/slack")
      assert html =~ "What this means for your data"
      assert html =~ "private DMs and other channels are invisible"
    end

    test "privacy block is hidden once Slack is connected (stub)", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "privacy-hide", status: :ready_for_onboarding})
      {:ok, _} = Tenants.set_channel_connected(tenant, :slack)

      conn = session_as(conn, Tenants.get_by_slug("privacy-hide"))
      {:ok, _view, html} = live(conn, ~p"/channels/slack")
      refute html =~ "What this means for your data"
    end

    test "clicking connect writes to the tenant and redirects to /brain", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "ill-connect", status: :ready_for_onboarding})
      conn = session_as(conn, tenant)

      {:ok, view, _html} = live(conn, ~p"/channels/slack")

      assert {:error, {:redirect, %{to: "/brain"}}} =
               view |> element("button[phx-click='connect']") |> render_click()

      reloaded = Tenants.get_by_slug("ill-connect")
      assert reloaded.connected_channels["slack"]["connected"] == true
    end

    test "when already connected, shows 'is listening' and a disconnect option", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "already", status: :ready_for_onboarding})
      {:ok, _} = Tenants.set_channel_connected(tenant, :slack)

      conn = session_as(conn, Tenants.get_by_slug("already"))
      {:ok, _view, html} = live(conn, ~p"/channels/slack")

      assert html =~ "Slack is"
      assert html =~ "listening"
      assert html =~ "Disconnect"
    end

    test "clicking disconnect clears the connection and stays on the page", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "unplug", status: :ready_for_onboarding})
      {:ok, _} = Tenants.set_channel_connected(tenant, :slack)

      conn = session_as(conn, Tenants.get_by_slug("unplug"))
      {:ok, view, _html} = live(conn, ~p"/channels/slack")

      html = view |> element("button[phx-click='disconnect']") |> render_click()
      assert html =~ "Connect Slack"

      reloaded = Tenants.get_by_slug("unplug")
      refute Map.has_key?(reloaded.connected_channels, "slack")
    end
  end
end
