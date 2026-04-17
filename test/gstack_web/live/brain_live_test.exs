defmodule GStackWeb.BrainLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Tenants
  alias GStackWeb.Plugs.CurrentTenant

  defp session_as(conn, tenant, opts \\ []) do
    conn = Plug.Test.init_test_session(conn, %{})
    conn = CurrentTenant.put_current_tenant(conn, tenant)

    case Keyword.get(opts, :pitched_ability) do
      nil -> conn
      id -> CurrentTenant.put_pitched_ability(conn, id)
    end
  end

  test "redirects to / when there's no current_tenant in the session", %{conn: conn} do
    assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/brain")
  end

  test "while provisioning with no connections, pushes the first channel connect", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "waking-soon", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Start here"
    assert html =~ "Connect Gmail"
    assert html =~ "Getting ready"
    # Brand should still be present
    assert html =~ "gbrain"
  end

  test "while provisioning with one connection, pitches the next channel", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "halfway", status: :provisioning})
    {:ok, tenant} = Tenants.set_channel_connected(tenant, :gmail)
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Keep going"
    assert html =~ "while your brain wakes up"
    assert html =~ "Connect Google Calendar"
    # Connected strip shows Gmail
    assert html =~ "Gmail"
  end

  test "when awake with connections, suggests an ability", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "all-set", status: :ready_for_onboarding})
    {:ok, tenant} = Tenants.set_channel_connected(tenant, :gmail)
    {:ok, tenant} = Tenants.set_channel_connected(tenant, :calendar)
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Your brain&#39;s ready"
    assert html =~ "Keep notes on everyone you talk to"
    assert html =~ "Show me how"
    assert html =~ "Ready"
  end

  test "when awake with no connections, still pushes the first channel", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "awake-empty", status: :ready_for_onboarding})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Start here"
    assert html =~ "Connect Gmail"
    assert html =~ "Ready"
  end

  test "when an ability was pitched at /begin, the hero leads with that ability", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "pitched", status: :provisioning})
    conn = session_as(conn, tenant, pitched_ability: "people_notes")

    {:ok, _view, html} = live(conn, ~p"/brain")

    assert html =~ "What you&#39;re unlocking"
    assert html =~ "Keep notes on everyone you talk to"
    # The first missing channel is still pitched as the next action
    assert html =~ "Connect Gmail"
    refute html =~ "Start here"
  end

  test "pitched zero-channel ability jumps straight to 'Turn it on' once awake", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "pitched-ready", status: :ready_for_onboarding})
    # ask_anything needs no channels — and this brain is awake
    conn = session_as(conn, tenant, pitched_ability: "ask_anything")

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Ask your brain anything"
    assert html =~ "Turn it on"
  end

  test "refreshes when it receives the :ready broadcast", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "refresh-me", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, view, html} = live(conn, ~p"/brain")
    assert html =~ "Getting ready"

    {:ok, _} =
      Tenants.complete_provisioning(tenant, %{
        machine_id: "m",
        volume_id: "v",
        host: "localhost",
        port: 18_999,
        gbrain_ref: "r"
      })

    send(view.pid, :ready)

    refreshed = render(view)
    assert refreshed =~ "Ready"
    refute refreshed =~ "Getting ready"
  end
end
