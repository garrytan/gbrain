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

  test "pending tenant shows 'Turn brain on' button", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "just-paid"})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Turn it on"
    assert html =~ "Turn brain on"
    assert html =~ "Your brain is ready to go"
  end

  test "pending tenant accessible via /brain/:slug", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "slug-access"})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain/slug-access")
    assert html =~ "Turn brain on"
  end

  test "redirects to / when there's no current_tenant in the session", %{conn: conn} do
    assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/brain")
  end

  test "provisioning shows step-by-step progress", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "waking-soon", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Waking up your brain"
    assert html =~ "Creating storage"
    assert html =~ "Starting machine"
    assert html =~ "Booting up"
  end

  test "provisioning with connected channels shows channel names in steps", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "has-gmail", status: :provisioning})
    {:ok, tenant} = Tenants.set_channel_connected(tenant, :gmail)
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Connecting Gmail"
  end

  test "progress events update the active step", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "progress-test", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, view, html} = live(conn, ~p"/brain")
    assert html =~ "Waking up your brain"

    send(view.pid, {:provision_progress, :creating_storage})
    html = render(view)
    assert html =~ "step-active"
    assert html =~ "Creating storage"

    send(view.pid, {:provision_progress, :starting_machine})
    html = render(view)
    # creating_storage should now be done
    assert html =~ "step-done"
  end

  test "when awake, shows chat interface", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "all-set", status: :ready_for_onboarding})
    {:ok, tenant} = Tenants.set_channel_connected(tenant, :gmail)
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Your brain is ready"
    assert html =~ "Talk to your brain"
    assert html =~ "Say something"
  end

  test "refreshes when it receives the :ready broadcast", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "refresh-me", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, view, html} = live(conn, ~p"/brain")
    assert html =~ "Waking up your brain"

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
    assert refreshed =~ "Your brain is ready"
    refute refreshed =~ "Waking up your brain"
  end
end
