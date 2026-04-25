defmodule GStackWeb.SmokeTest do
  @moduledoc """
  Render-every-page smoke test. Catches template-level regressions (bad
  assigns, missing imports, broken route refs) by hitting every public
  route in both signed-out and signed-in states.

  When a render bug slips past the more specific tests — like the
  `not @current_user` that crashed the ability page after we added the
  FetchCurrentUser plug — this test is the safety net that catches it.
  """

  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Abilities

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "marketing — anonymous" do
    test "GET / renders", %{conn: conn} do
      conn = get(conn, ~p"/")
      assert html_response(conn, 200) =~ "gbrain"
    end

    test "GET /privacy renders", %{conn: conn} do
      conn = get(conn, ~p"/privacy")
      assert html_response(conn, 200)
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

    test "GET / renders with the user's name in the header", %{conn: conn, user: user} do
      conn = get(conn, ~p"/")
      body = html_response(conn, 200)
      assert body =~ user.name
    end

    test "GET /abilities/:id renders every ability with signed-in CTA", %{conn: conn} do
      for ability <- Abilities.all() do
        conn = get(conn, ~p"/abilities/#{ability.id}")
        body = html_response(conn, 200)
        assert body =~ ability.ornament, "Expected ornament on #{ability.id}"
        # Signed-in users should see the direct "Start" CTA, not the OAuth one.
        assert body =~ "/checkout/start?ability=#{ability.id}",
               "Expected signed-in CTA on #{ability.id}"
      end
    end

    test "GET /privacy renders", %{conn: conn} do
      conn = get(conn, ~p"/privacy")
      assert html_response(conn, 200)
    end
  end

  describe "workspace LiveViews — signed in" do
    setup %{conn: conn} do
      user = user_fixture(name: "Test Person", email: "test@example.com")
      {:ok, conn: session_as(conn, user), user: user}
    end

    test "/workspace mounts and renders", %{conn: conn, user: user} do
      {:ok, _view, html} = live(conn, ~p"/workspace")
      assert html =~ user.name
      assert html =~ "Your brains"
    end

    test "/workspace/account mounts and renders", %{conn: conn, user: user} do
      {:ok, _view, html} = live(conn, ~p"/workspace/account")
      assert html =~ user.name
      assert html =~ "Account"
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
