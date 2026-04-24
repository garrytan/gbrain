defmodule GStackWeb.SmokeTest do
  @moduledoc """
  Every public-facing route is rendered end-to-end, both anonymous and as a
  logged-in tenant. This is the net that catches "the page explodes when I
  open it in a browser" — heex compile errors, LiveView mount crashes, a
  template reference to a removed assign, a catalog page that broke because
  someone edited a frontmatter field without updating the view.

  The unit/feature tests go deep on behavior; this file is wide and shallow:
  every route, every session mode, no 5xx, no mount crash.

  Add a new public route? Add it here. If this test doesn't cover a route
  that ships to production, we can't claim the smoke screen catches
  explosions.
  """

  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Abilities
  alias GStackWeb.Plugs.CurrentTenant

  # ----- Anonymous (no tenant in session) ----------------------------------

  describe "anonymous visitor" do
    test "GET / renders 200", %{conn: conn} do
      assert conn |> get(~p"/") |> html_response(200)
    end

    test "GET /privacy renders 200", %{conn: conn} do
      assert conn |> get(~p"/privacy") |> html_response(200)
    end

    test "GET every ability page renders 200", %{conn: conn} do
      for a <- Abilities.all() do
        resp = conn |> get(~p"/abilities/#{a.id}") |> html_response(200)
        escaped = Phoenix.HTML.html_escape(a.title) |> Phoenix.HTML.safe_to_string()
        assert resp =~ escaped, "ability page #{a.id} didn't render its title"
      end
    end

    test "GET an unknown ability redirects, does not 500", %{conn: conn} do
      assert redirected_to(get(conn, ~p"/abilities/does-not-exist")) == "/"
    end

    test "GET /brain redirects to / (no tenant)", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/brain")
    end

    test "GET /channels/:id redirects to / (no tenant)", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/channels/gmail")
    end
  end

  # ----- Logged-in tenant ---------------------------------------------------

  describe "with a tenant in session" do
    setup do
      tenant = tenant_fixture(%{status: :ready_for_onboarding})
      {:ok, tenant: tenant}
    end

    defp session_as(conn, tenant) do
      conn
      |> Plug.Test.init_test_session(%{})
      |> CurrentTenant.put_current_tenant(tenant)
    end

    test "GET / renders the homepage (no redirect)", %{conn: conn, tenant: tenant} do
      resp = conn |> session_as(tenant) |> get(~p"/")
      assert html_response(resp, 200) =~ "A shared brain"
    end

    test "/brain LiveView mounts without crashing", %{conn: conn, tenant: tenant} do
      {:ok, _view, html} = live(session_as(conn, tenant), ~p"/brain")
      assert html =~ "brain"
    end

    test "every channel's LiveView mounts without crashing", %{conn: conn, tenant: tenant} do
      for channel <- GStack.Channels.all() do
        {:ok, _view, html} =
          live(session_as(conn, tenant), ~p"/channels/#{channel.id}")

        escaped = Phoenix.HTML.html_escape(channel.title) |> Phoenix.HTML.safe_to_string()

        assert html =~ escaped,
               "channel page #{channel.id} didn't render its title"
      end
    end

    test "each ability page renders with a tenant in session", %{conn: conn, tenant: tenant} do
      conn = session_as(conn, tenant)

      for a <- Abilities.all() do
        resp = conn |> get(~p"/abilities/#{a.id}") |> html_response(200)
        escaped = Phoenix.HTML.html_escape(a.title) |> Phoenix.HTML.safe_to_string()
        assert resp =~ escaped, "ability page #{a.id} didn't render its title"
      end
    end
  end
end
