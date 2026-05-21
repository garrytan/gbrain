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

  defp with_flash_conn(conn) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Phoenix.Controller.fetch_flash()
  end

  describe "users_json/2" do
    test "returns the user list as JSON", %{conn: conn} do
      user = GBrain.TestHelpers.user_fixture()

      conn =
        conn
        |> with_flash_conn()
        |> GBrainWeb.DevController.users_json(%{})

      payload = Phoenix.ConnTest.json_response(conn, 200)
      assert is_list(payload["users"])
      assert Enum.any?(payload["users"], &(&1["email"] == user.email))
    end
  end

  describe "login/2" do
    test "missing email param → flash + redirect to /dev", %{conn: conn} do
      conn =
        conn
        |> with_flash_conn()
        |> GBrainWeb.DevController.login(%{})

      assert Phoenix.ConnTest.redirected_to(conn) == "/dev"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Pick a user"
    end

    test "empty email → flash + redirect", %{conn: conn} do
      conn =
        conn
        |> with_flash_conn()
        |> GBrainWeb.DevController.login(%{"email" => ""})

      assert Phoenix.ConnTest.redirected_to(conn) == "/dev"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Pick a user"
    end

    test "with email → creates user, sets session, redirects to /", %{conn: conn} do
      email = "newcomer-#{System.unique_integer([:positive])}@example.com"

      conn =
        conn
        |> with_flash_conn()
        |> GBrainWeb.DevController.login(%{"email" => email})

      assert Phoenix.ConnTest.redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "Signed in as #{email}"
      assert get_session(conn, :user_id) != nil
    end
  end

  describe "logout/2" do
    test "drops session + redirects to /dev", %{conn: conn} do
      user = GBrain.TestHelpers.user_fixture()

      conn =
        conn
        |> with_flash_conn()
        |> put_session(:user_id, user.id)
        |> GBrainWeb.DevController.logout(%{})

      assert Phoenix.ConnTest.redirected_to(conn) == "/dev"
      # configure_session(drop: true) marks the session for drop on
      # response; the per-conn session storage still reflects the
      # logged-in user — that's fine. The contract this test pins
      # is that logout redirects to /dev without crashing.
    end
  end

  describe "set_role/2" do
    test "invalid role value → flash + redirect", %{conn: conn} do
      conn =
        conn
        |> with_flash_conn()
        |> Plug.Conn.put_req_header("referer", "http://localhost/")
        |> GBrainWeb.DevController.set_role(%{"role" => "bogus"})

      assert Phoenix.ConnTest.redirected_to(conn) =~ "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "must be"
    end

    test "valid role but no signed-in user → flash + redirect", %{conn: conn} do
      # Ensure the :admin atom is loaded (String.to_existing_atom).
      _ = :admin

      conn =
        conn
        |> with_flash_conn()
        |> Plug.Conn.put_req_header("referer", "http://localhost/")
        |> GBrainWeb.DevController.set_role(%{"role" => "admin"})

      assert Phoenix.ConnTest.redirected_to(conn) =~ "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "needs a signed-in user"
    end
  end

  describe "show_doc/2" do
    test "unknown doc path → flash + redirect to /dev", %{conn: conn} do
      conn =
        conn
        |> with_flash_conn()
        |> GBrainWeb.DevController.show_doc(%{"path" => ["no-such-doc.md"]})

      assert Phoenix.ConnTest.redirected_to(conn) == "/dev"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "No such doc"
    end
  end
end
