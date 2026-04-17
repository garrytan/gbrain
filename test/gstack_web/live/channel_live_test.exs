defmodule GStackWeb.ChannelLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Tenants
  alias GStackWeb.Plugs.CurrentTenant

  defp session_as(conn, tenant) do
    conn
    |> Plug.Test.init_test_session(%{})
    |> CurrentTenant.put_current_tenant(tenant)
  end

  test "redirects to / without a current tenant", %{conn: conn} do
    assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/channels/gmail")
  end

  test "shows the channel title, tagline, and trust line", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "conn-me", status: :ready_for_onboarding})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/channels/gmail")
    assert html =~ "Connect Gmail"
    assert html =~ "So your brain can read what you read"
    assert html =~ "Read-only access"
  end

  test "connect screen shows the per-channel privacy block for Gmail", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "privacy-gmail", status: :ready_for_onboarding})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/channels/gmail")
    assert html =~ "What this means for your data"
    assert html =~ "gmail.readonly"
    assert html =~ "not a shared"
    assert html =~ ~s(href="/privacy")
  end

  test "connect screen shows the per-channel privacy block for Slack", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "privacy-slack", status: :ready_for_onboarding})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/channels/slack")
    assert html =~ "What this means for your data"
    assert html =~ "private DMs and other channels are invisible"
  end

  test "privacy block is hidden once the channel is connected", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "privacy-hide", status: :ready_for_onboarding})
    {:ok, _} = Tenants.set_channel_connected(tenant, :gmail)

    conn = session_as(conn, Tenants.get_by_slug("privacy-hide"))
    {:ok, _view, html} = live(conn, ~p"/channels/gmail")
    refute html =~ "What this means for your data"
  end

  test "clicking connect writes to the tenant and redirects to /brain", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "ill-connect", status: :ready_for_onboarding})
    conn = session_as(conn, tenant)

    {:ok, view, _html} = live(conn, ~p"/channels/gmail")

    assert {:error, {:redirect, %{to: "/brain"}}} =
             view |> element("button[phx-click='connect']") |> render_click()

    reloaded = Tenants.get_by_slug("ill-connect")
    assert reloaded.connected_channels["gmail"]["connected"] == true
  end

  test "when already connected, shows 'is listening' and a disconnect option", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "already", status: :ready_for_onboarding})
    {:ok, _} = Tenants.set_channel_connected(tenant, :gmail)

    conn = session_as(conn, Tenants.get_by_slug("already"))
    {:ok, _view, html} = live(conn, ~p"/channels/gmail")

    assert html =~ "Gmail is"
    assert html =~ "listening"
    assert html =~ "Disconnect"
  end

  test "clicking disconnect clears the connection and stays on the page", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "unplug", status: :ready_for_onboarding})
    {:ok, _} = Tenants.set_channel_connected(tenant, :gmail)

    conn = session_as(conn, Tenants.get_by_slug("unplug"))
    {:ok, view, _html} = live(conn, ~p"/channels/gmail")

    html = view |> element("button[phx-click='disconnect']") |> render_click()
    assert html =~ "Connect Gmail"
    assert html =~ "Read-only access"

    reloaded = Tenants.get_by_slug("unplug")
    refute Map.has_key?(reloaded.connected_channels, "gmail")
  end
end
