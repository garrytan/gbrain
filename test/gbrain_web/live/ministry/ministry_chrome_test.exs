defmodule GBrainWeb.Ministry.ChromeTest do
  @moduledoc """
  Chrome smoke for every ministry LiveView that doesn't take a
  required url-param. Admin gate = email allow-list in
  `:admin_emails` app config. Each test adds the admin email,
  signs the user in via session, mounts the LV, and asserts a
  title-bearing string in the body.

  Per-LV bodies (data shaping, event handlers) live in their own
  tests — this file catches router/auth/template regressions at 0%
  coverage cost.
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    admin_email = "admin-#{System.unique_integer([:positive])}@example.com"
    Application.put_env(:gbrain, :admin_emails, [admin_email])

    on_exit(fn ->
      if prior do
        Application.put_env(:gbrain, :admin_emails, prior)
      else
        Application.delete_env(:gbrain, :admin_emails)
      end
    end)

    user = user_fixture(email: admin_email)
    {:ok, user: user}
  end

  defp signed_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  @ministry_paths %{
    "/ministry/" => ~r/overview|current state/i,
    "/ministry/machines" => ~r/machines|cockpit/i,
    "/ministry/machines/inventory" => "inventory",
    "/ministry/machines/drift" => ~r/drift|inventory/i,
    "/ministry/inference" => "inference",
    "/ministry/waitlist" => "waitlist",
    "/ministry/gratis" => "gratis",
    "/ministry/gratis/new" => ~r/gratis|recipients|emails/i,
    "/ministry/harnesses" => ~r/harnesses|brains/i,
    "/ministry/system" => ~r/system|node|oban/i
  }

  describe "anonymous → 404 (existence hidden)" do
    test "every ministry path 404s anonymous", %{conn: conn} do
      for {path, _match} <- @ministry_paths do
        # The router pipeline raises NoRouteError which Phoenix's
        # action_dispatch-style error handler converts to a 404
        # response. Either shape is acceptable; both signal "you
        # do not see this section."
        assert get(conn, path).status == 404,
               "expected 404 for anonymous on #{path}"
      end
    end
  end

  describe "non-admin → 404" do
    test "every ministry path 404s a non-admin signed-in user", %{conn: conn} do
      stranger = user_fixture()

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, stranger.id)

      for {path, _match} <- @ministry_paths do
        assert get(conn, path).status == 404,
               "expected 404 for non-admin on #{path}"
      end
    end
  end

  describe "admin → chrome renders" do
    test "every ministry path renders chrome for an admin user", %{conn: conn, user: user} do
      conn = signed_in(conn, user)

      for {path, match} <- @ministry_paths do
        {:ok, _view, html} = live(conn, path)

        case match do
          %Regex{} ->
            assert html =~ match, "#{path}: expected #{inspect(match)} in body"

          str when is_binary(str) ->
            assert html =~ str, "#{path}: expected #{inspect(str)} in body"
        end
      end
    end
  end
end
