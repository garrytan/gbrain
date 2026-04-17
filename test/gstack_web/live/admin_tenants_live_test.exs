defmodule GStackWeb.AdminTenantsLiveTest do
  use GStackWeb.ConnCase, async: true
  use Oban.Testing, repo: GStack.Repo

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Infra.Adapters.Stub
  alias GStack.Workers.ProvisionJob

  setup do
    {:ok, agent} = Stub.start_link()
    Process.put(:stub_agent, agent)
    :ok
  end

  test "renders tenant list", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "list-test"})
    {:ok, _view, html} = live(conn, "/admin/fleet")
    assert html =~ "All brains"
    assert html =~ tenant.slug
  end

  test "create form enqueues ProvisionJob", %{conn: conn} do
    {:ok, view, _html} = live(conn, "/admin/fleet")

    view
    |> form("form", %{"slug" => "neo", "plan_id" => "starter", "region" => "local"})
    |> render_submit()

    assert [%Oban.Job{worker: "GStack.Workers.ProvisionJob"}] = all_enqueued(worker: ProvisionJob)
    assert render(view) =~ "neo"
  end

  test "invalid slug shows an error flash", %{conn: conn} do
    {:ok, view, _html} = live(conn, "/admin/fleet")

    html =
      view
      |> form("form", %{"slug" => "BAD_SLUG", "plan_id" => "starter", "region" => "local"})
      |> render_submit()

    assert html =~ "slug"
  end
end
