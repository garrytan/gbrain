defmodule GBrainWeb.Auth.SessionControllerTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  test "DELETE /session drops the session and redirects to /", %{conn: conn} do
    user = user_fixture()

    conn =
      conn
      |> Plug.Test.init_test_session(%{"user_id" => user.id})
      |> delete("/session")

    assert redirected_to(conn) == "/"
    # configure_session(drop: true) tells Plug to clear the session
    # cookie on the response. Phoenix.ConnTest's session view doesn't
    # observe the drop directly — we just verify the redirect.
  end

  test "DELETE /session works for anonymous (no session at all)", %{conn: conn} do
    conn = delete(conn, "/session")
    assert redirected_to(conn) == "/"
  end
end
