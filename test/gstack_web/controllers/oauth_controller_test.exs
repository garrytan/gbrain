defmodule GStackWeb.OAuthControllerTest do
  use GStackWeb.ConnCase, async: true

  describe "GET /auth/google" do
    test "redirects to Google's authorization endpoint", %{conn: conn} do
      conn = get(conn, ~p"/auth/google?ability=people_notes")

      location = redirected_to(conn, 302)
      assert location =~ "accounts.google.com"
      assert location =~ "response_type=code"
      assert location =~ "gmail.readonly"
      assert location =~ "calendar.readonly"
    end

    test "stores the ability slug in session for the callback", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?ability=people_notes")

      assert get_session(conn, :oauth_ability) == "people_notes"
    end

    test "stores a random state for CSRF protection", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/auth/google?ability=people_notes")

      state = get_session(conn, :oauth_state)
      assert is_binary(state)
      assert byte_size(state) > 10
    end
  end

  describe "GET /auth/google/callback" do
    test "rejects a callback with mismatched state", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "expected", oauth_ability: "people_notes"})
        |> get(~p"/auth/google/callback?code=fake&state=wrong")

      assert redirected_to(conn) == "/abilities/people_notes/setup"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "state mismatch"
    end

    test "handles user-cancelled OAuth", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s", oauth_ability: "people_notes"})
        |> get(~p"/auth/google/callback?error=access_denied")

      assert redirected_to(conn) == "/abilities/people_notes/setup"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "cancelled"
    end

    test "redirects to / when no ability was stored", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{oauth_state: "s", oauth_ability: ""})
        |> get(~p"/auth/google/callback?error=access_denied")

      assert redirected_to(conn) == "/"
    end
  end
end
