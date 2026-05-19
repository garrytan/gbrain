defmodule GBrainWeb.Ministry.DriftLiveTest do
  @moduledoc """
  Smoke test the /ministry/drift LiveView for the two states it has
  to render correctly: empty (no drift) and populated (≥1 brain has
  drift). Auth + chrome wiring are covered by the existing ministry
  LV tests; this one is just about the body content.
  """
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

  test "renders empty state when no drift exists", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/ministry/fleet/drift")
    assert html =~ "No drift detected"
  end

  test "lists harnesses with at least one drifted field", %{conn: conn} do
    # Seed a brain where the entitlement and machine disagree on
    # memory_mb so the scan reports it.
    org = org_fixture()
    harness = harness_fixture(org)
    machine = machine_fixture(%{status: :running})

    {:ok, _} =
      harness
      |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
      |> GBrain.Repo.update()

    %Entitlement{
      harness_id: harness.id,
      memory_mb: 8192,
      volume_gb: 20
    }
    |> GBrain.Repo.insert!()

    {:ok, _} =
      machine
      |> Machine.resource_spec_changeset(%{memory_mb: 4096, volume_gb: 20})
      |> GBrain.Repo.update()

    {:ok, _view, html} = live(conn, ~p"/ministry/fleet/drift")

    assert html =~ "1 brain"
    assert html =~ "memory_mb"
    assert html =~ "8192"
    assert html =~ "4096"

    refute html =~ "volume_gb",
           "volume_gb is aligned (20 == 20); should not appear in the drift list"
  end

  test "refresh button re-runs the scan", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/ministry/fleet/drift")
    refreshed_html = render_click(view, "refresh")
    assert refreshed_html =~ "drift"
  end
end
