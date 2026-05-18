defmodule GBrainWeb.Ministry.HarnessActivityLiveTest do
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.AdminBus

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    Application.put_env(:gbrain, :admin_emails, ["brad@overton.xyz"])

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

  test "renders the brain header for an admin", %{conn: conn} do
    admin = user_fixture(email: "brad@overton.xyz")
    org = org_fixture()
    harness = harness_fixture(org, name: "Watch SF")

    {:ok, _lv, html} =
      live(signed_in(conn, admin.id), ~p"/ministry/harnesses/#{harness.id}/activity")

    assert html =~ "Watch SF"
    assert html =~ "Waiting for events"
  end

  test "appends events from the AdminBus as they're broadcast", %{conn: conn} do
    admin = user_fixture(email: "brad@overton.xyz")
    org = org_fixture()
    harness = harness_fixture(org)

    {:ok, lv, _html} =
      live(signed_in(conn, admin.id), ~p"/ministry/harnesses/#{harness.id}/activity")

    :ok =
      AdminBus.broadcast(harness.id, %{
        kind: :chat_error,
        source: :test_runner,
        summary: "ping failed"
      })

    # `render(lv)` flushes the pending PubSub message into a render cycle
    # before sampling the HTML — without it the broadcast can race the
    # assertion. The render itself returns the latest HTML.
    html = render(lv)
    assert html =~ "ping failed"
    assert html =~ "chat_error"
    assert html =~ "test_runner"
  end

  test "missing harness redirects to admin index", %{conn: conn} do
    admin = user_fixture(email: "brad@overton.xyz")

    assert {:error, {:redirect, %{to: path}}} =
             live(signed_in(conn, admin.id), ~p"/ministry/harnesses/9999999/activity")

    assert path == ~p"/ministry/harnesses"
  end
end
