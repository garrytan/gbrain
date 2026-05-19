defmodule GBrainWeb.Ministry.InventoryLiveTest do
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Entitlement
  alias GBrain.Machines.Machine

  setup %{conn: conn} do
    user = user_fixture()
    Application.put_env(:gbrain, :admin_emails, [user.email])

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, user.id)

    on_exit(fn -> Application.delete_env(:gbrain, :admin_emails) end)

    %{conn: conn, user: user}
  end

  test "renders empty state when no brains exist", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/ministry/fleet/inventory")
    assert html =~ "No brains in the system"
  end

  test "lists every brain with its running spec", %{conn: conn} do
    org = org_fixture(%{name: "Acme"})
    harness = harness_fixture(org, %{name: "alpha"})
    machine = machine_fixture(%{status: :running})

    {:ok, _} =
      harness
      |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
      |> GBrain.Repo.update()

    %Entitlement{
      harness_id: harness.id,
      plan_id: "explorer",
      docker_image: "registry.fly.io/test-runtime:abc",
      fly_size: "shared-cpu-2x",
      memory_mb: 4096,
      volume_gb: 10
    }
    |> GBrain.Repo.insert!()

    {:ok, _} =
      machine
      |> Machine.image_ref_changeset("registry.fly.io/test-runtime:abc")
      |> GBrain.Repo.update()

    {:ok, _} =
      machine
      |> Machine.resource_spec_changeset(%{
        fly_size: "shared-cpu-2x",
        memory_mb: 4096,
        volume_gb: 10
      })
      |> GBrain.Repo.update()

    {:ok, _view, html} = live(conn, ~p"/ministry/fleet/inventory")

    assert html =~ "alpha"
    assert html =~ "Acme"
    # Image string has the registry prefix stripped in the cell renderer
    assert html =~ "test-runtime:abc"
    assert html =~ "shared-cpu-2x"
    assert html =~ "4096"
  end

  test "renders an entitlement-vs-running diff cell on drift", %{conn: conn} do
    # Brain whose running memory doesn't match the entitlement —
    # the diff_cell should call out the entitled value alongside.
    org = org_fixture()
    harness = harness_fixture(org)
    machine = machine_fixture(%{status: :running})

    {:ok, _} =
      harness
      |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
      |> GBrain.Repo.update()

    %Entitlement{
      harness_id: harness.id,
      memory_mb: 8192
    }
    |> GBrain.Repo.insert!()

    {:ok, _} =
      machine
      |> Machine.resource_spec_changeset(%{memory_mb: 4096})
      |> GBrain.Repo.update()

    {:ok, _view, html} = live(conn, ~p"/ministry/fleet/inventory")

    assert html =~ "4096"
    # Drift surfaces the entitled value in the diff cell.
    assert html =~ "entitled:"
    assert html =~ "8192"
  end

  test "refresh re-runs the snapshot", %{conn: conn} do
    {:ok, view, _} = live(conn, ~p"/ministry/fleet/inventory")
    refreshed = render_click(view, "refresh")
    assert refreshed =~ "inventory"
  end
end
