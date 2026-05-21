defmodule GBrainWeb.Auth.ClosedControllerTest do
  @moduledoc """
  Renders the "doors closed" screen for the :closed gate. The pin
  is the response shape (503 + no layout).
  """

  use GBrainWeb.ConnCase, async: true

  test "GET /closed returns 503 with the closed copy", %{conn: conn} do
    conn = get(conn, "/closed")

    assert conn.status == 503
    assert html_response(conn, 503)
  end
end
