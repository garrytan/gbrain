defmodule GBrainWeb.SmokeTest do
  @moduledoc """
  Render-every-page smoke test. Catches template-level regressions (bad
  assigns, missing imports, broken route refs) by hitting every public
  route in both signed-out and signed-in states.

  When a render bug slips past the more specific tests — like the
  `not @current_user` that crashed the ability page after we added the
  FetchCurrentUser plug — this test is the safety net that catches it.
  """

  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Abilities

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "marketing — anonymous" do
    test "GET / renders", %{conn: conn} do
      conn = get(conn, ~p"/")
      assert html_response(conn, 200) =~ "gbrain"
    end

    test "GET /trust renders the hub", %{conn: conn} do
      conn = get(conn, ~p"/trust")
      assert html_response(conn, 200) =~ "Trust"
    end

    test "GET /trust/:slug renders for every trust doc", %{conn: conn} do
      for slug <- ~w(terms privacy security) do
        conn = get(conn, ~p"/trust/#{slug}")
        assert html_response(conn, 200), "expected /trust/#{slug} to 200"
      end
    end

    test "GET /privacy 301s to /trust/privacy (legacy alias)", %{conn: conn} do
      conn = get(conn, ~p"/privacy")
      assert redirected_to(conn, 301) == "/trust/privacy"
    end

    test "GET /abilities/:id renders every ability in the catalog", %{conn: conn} do
      for ability <- Abilities.all() do
        conn = get(conn, ~p"/abilities/#{ability.id}")
        body = html_response(conn, 200)
        assert body =~ ability.ornament, "Expected ornament on #{ability.id}"
        assert body =~ "Sign in to start", "Expected anonymous CTA on #{ability.id}"
      end
    end
  end

  describe "marketing — signed in" do
    setup %{conn: conn} do
      user = user_fixture(name: "Test Person", email: "test@example.com")
      {:ok, conn: session_as(conn, user), user: user}
    end

    test "GET / now redirects signed-in users to /workspace (not the marketing page)", %{
      conn: conn
    } do
      conn = get(conn, ~p"/")
      assert redirected_to(conn) == "/workspace"
    end

    test "GET /home renders the marketing page with the user's name", %{conn: conn, user: user} do
      # /home is how a signed-in user revisits the marketing surface;
      # / sends them straight into the app instead.
      conn = get(conn, ~p"/home")
      body = html_response(conn, 200)
      assert body =~ user.name
    end

    test "GET /abilities/:id renders every ability with signed-in CTA", %{conn: conn} do
      for ability <- Abilities.all() do
        conn = get(conn, ~p"/abilities/#{ability.id}")
        body = html_response(conn, 200)
        assert body =~ ability.ornament, "Expected ornament on #{ability.id}"
        # Signed-in users should see the direct "Start" CTA, not the OAuth one.
        assert body =~ "/checkout/abilities/#{ability.id}",
               "Expected signed-in CTA on #{ability.id}"
      end
    end

    test "GET /trust/:slug renders for signed-in users too", %{conn: conn} do
      for slug <- ~w(terms privacy security) do
        conn = get(conn, ~p"/trust/#{slug}")
        assert html_response(conn, 200), "expected /trust/#{slug} to 200 for signed-in user"
      end
    end
  end

  describe "workspace LiveViews — signed in, single org" do
    setup %{conn: conn} do
      user = user_fixture(name: "Test Person", email: "test@example.com")
      org = org_fixture(creator: user, name: "Acme")
      {:ok, conn: session_as(conn, user), user: user, org: org}
    end

    test "/workspace redirects single-org users straight to their org dashboard", %{
      conn: conn,
      org: org
    } do
      assert {:error, {:redirect, %{to: to}}} = live(conn, ~p"/workspace")
      assert to == "/workspace/orgs/#{org.id}"
    end

    test "/workspace/orgs/:id mounts and renders the brain grid", %{
      conn: conn,
      user: user,
      org: org
    } do
      {:ok, _view, html} = live(conn, ~p"/workspace/orgs/#{org.id}")
      assert html =~ user.name
      assert html =~ org.name
    end

    test "/workspace/account mounts and renders", %{conn: conn, user: user} do
      {:ok, _view, html} = live(conn, ~p"/workspace/account")
      assert html =~ user.name
      assert html =~ "Profile"
    end
  end

  describe "workspace LiveViews — signed in, multi-org" do
    setup %{conn: conn} do
      user = user_fixture(name: "Test Person", email: "test@example.com")
      _org_a = org_fixture(creator: user, name: "Acme")
      _org_b = org_fixture(creator: user, name: "Globex")
      {:ok, conn: session_as(conn, user), user: user}
    end

    test "/workspace renders the org picker when the user has multiple orgs", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/workspace")
      assert html =~ "Pick a workspace"
      assert html =~ "Acme"
      assert html =~ "Globex"
    end
  end

  describe "workspace LiveViews — anonymous" do
    test "/workspace redirects to /", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace")
    end

    test "/workspace/account redirects to /", %{conn: conn} do
      assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/workspace/account")
    end
  end
end
