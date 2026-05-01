defmodule GBrainWeb.DevControllerTest do
  # async: false — the action calls DevOnly.ensure!/0, which reads
  # :dev_routes from app env. We flip it for these tests.
  use GBrainWeb.ConnCase, async: false

  setup do
    original = Application.get_env(:gbrain, :dev_routes)
    Application.put_env(:gbrain, :dev_routes, true)

    on_exit(fn ->
      if original == nil,
        do: Application.delete_env(:gbrain, :dev_routes),
        else: Application.put_env(:gbrain, :dev_routes, original)
    end)

    :ok
  end

  describe "toggle_toolbar/2" do
    # The route itself only exists when :dev_routes is set at compile
    # time (dev only), so we exercise the controller action directly
    # rather than POSTing through the router.

    test "flips :dev_toolbar_shown in the session, off → on", %{conn: conn} do
      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> GBrainWeb.DevController.toggle_toolbar(%{})

      assert get_session(conn, :dev_toolbar_shown) == true
    end

    test "flips :dev_toolbar_shown in the session, on → off", %{conn: conn} do
      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{dev_toolbar_shown: true})
        |> GBrainWeb.DevController.toggle_toolbar(%{})

      assert get_session(conn, :dev_toolbar_shown) == false
    end

    test "redirects back to the page that triggered it", %{conn: conn} do
      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_req_header("referer", "http://localhost/workspace/orgs/1/members")
        |> GBrainWeb.DevController.toggle_toolbar(%{})

      assert redirected_to(conn) == "/workspace/orgs/1/members"
    end

    test "raises when :dev_routes is off", %{conn: conn} do
      Application.put_env(:gbrain, :dev_routes, false)

      assert_raise GBrainWeb.DevOnly.ProductionLeakError, fn ->
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> GBrainWeb.DevController.toggle_toolbar(%{})
      end
    end
  end

  describe "GBrainWeb.Layouts.dev_toolbar_shown?/1" do
    test "true when session flag is true", %{conn: conn} do
      conn = Phoenix.ConnTest.init_test_session(conn, %{dev_toolbar_shown: true})
      assert GBrainWeb.Layouts.dev_toolbar_shown?(conn)
    end

    test "false when session flag is missing or false", %{conn: conn} do
      conn = Phoenix.ConnTest.init_test_session(conn, %{})
      refute GBrainWeb.Layouts.dev_toolbar_shown?(conn)

      conn = Phoenix.ConnTest.init_test_session(conn, %{dev_toolbar_shown: false})
      refute GBrainWeb.Layouts.dev_toolbar_shown?(conn)
    end

    test "false for non-conn fallback (e.g. socket-only)" do
      refute GBrainWeb.Layouts.dev_toolbar_shown?(nil)
    end
  end
end
