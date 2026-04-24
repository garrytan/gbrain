defmodule GStackWeb.AbilityControllerTest do
  use GStackWeb.ConnCase, async: true

  import GStack.TestHelpers

  alias GStack.Tenants
  alias GStackWeb.Plugs.CurrentTenant

  defp session_as(conn, tenant) do
    conn
    |> Plug.Test.init_test_session(%{})
    |> CurrentTenant.put_current_tenant(tenant)
  end

  describe "GET /abilities/:id — public" do
    test "renders the ability to anonymous visitors", %{conn: conn} do
      conn = get(conn, ~p"/abilities/people-notes")
      html = html_response(conn, 200)

      assert html =~ "Keep notes on everyone you talk to"
      assert html =~ "Your inbox and calendar, read between the lines"
      assert html =~ "Gmail"
      assert html =~ "Google Calendar"
    end

    test "renders the markdown body as HTML", %{conn: conn} do
      conn = get(conn, ~p"/abilities/people-notes")
      html = html_response(conn, 200)

      assert html =~ "<h1>"
      assert html =~ "Your brain, quietly taking notes"
    end

    test "primary CTA links to the setup flow", %{conn: conn} do
      conn = get(conn, ~p"/abilities/people-notes")
      html = html_response(conn, 200)

      assert html =~ ~s(href="/abilities/people-notes/setup")
      assert html =~ "Start setup"
    end

    test "shows the setup flow: connect → pick a brain → checkout", %{conn: conn} do
      conn = get(conn, ~p"/abilities/people-notes")
      html = html_response(conn, 200)

      assert html =~ "Here's how setup works"
      assert html =~ "Connect what it reads from"
      assert html =~ "Google"
      assert html =~ "Gmail, Google Calendar, read-only."
      assert html =~ "Pick a brain"
      assert html =~ "Check out"
    end

    test "CTA caption tells the user the immediate next step (single OAuth provider)", %{conn: conn} do
      html = conn |> get(~p"/abilities/people-notes") |> html_response(200)
      assert html =~ "Next: sign in to Google."
    end

    test "CTA caption names both providers when an ability needs multiple", %{conn: conn} do
      html = conn |> get(~p"/abilities/signal-detection") |> html_response(200)
      assert html =~ "Next: sign in to Google and Slack."
    end

    test "CTA caption for a files-only ability reads as an upload prompt", %{conn: conn} do
      html = conn |> get(~p"/abilities/knowledge-from-notes") |> html_response(200)
      assert html =~ "Next: point your brain at some notes and files."
    end

    test "zero-channel ability skips the 'connect' step and points at pick-a-brain", %{conn: conn} do
      conn = get(conn, ~p"/abilities/ask-anything")
      html = html_response(conn, 200)

      assert html =~ "Here's how setup works"
      refute html =~ "Connect what it reads from"
      assert html =~ "Pick a brain"
      assert html =~ "Check out"
      assert html =~ "Next: pick a brain tier."
    end

    test "redirects to / on unknown ability", %{conn: conn} do
      conn = get(conn, ~p"/abilities/not-a-thing")
      assert redirected_to(conn) == "/"
    end
  end

  describe "GET /abilities/:id — with a tenant" do
    test "shows 'Connect X' when a required channel is missing", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "needs-stuff", status: :ready_for_onboarding})
      conn = session_as(conn, tenant) |> get(~p"/abilities/people-notes")
      html = html_response(conn, 200)

      assert html =~ "Connect Gmail"
      refute html =~ "Turn it on"
      refute html =~ "Start setup"
    end

    test "shows 'Turn it on' once all channels connected", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "all-set", status: :ready_for_onboarding})
      {:ok, tenant} = Tenants.set_channel_connected(tenant, :gmail)
      {:ok, tenant} = Tenants.set_channel_connected(tenant, :calendar)

      conn = session_as(conn, tenant) |> get(~p"/abilities/people-notes")
      html = html_response(conn, 200)

      assert html =~ "Turn it on"
      refute html =~ "Connect Gmail"
    end

    test "a zero-channel ability is always ready and omits 'What it needs'", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "free-one", status: :ready_for_onboarding})
      conn = session_as(conn, tenant) |> get(~p"/abilities/ask-anything")
      html = html_response(conn, 200)

      assert html =~ "Ask your brain anything"
      assert html =~ "Turn it on"
      refute html =~ "What it needs"
    end

    test "redirects to /brain on unknown ability when there's a tenant", %{conn: conn} do
      tenant = tenant_fixture(%{slug: "somebody", status: :ready_for_onboarding})
      conn = session_as(conn, tenant) |> get(~p"/abilities/not-a-thing")
      assert redirected_to(conn) == "/brain"
    end
  end

  describe "POST /abilities/:id/install" do
    test "redirects to /brain with a flash", %{conn: conn} do
      conn = post(conn, ~p"/abilities/people-notes/install")

      assert redirected_to(conn) == "/brain"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "first thing"
    end

    test "on unknown ability, redirects home with an error flash", %{conn: conn} do
      conn = post(conn, ~p"/abilities/not-a-thing/install")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Not found"
    end
  end
end
