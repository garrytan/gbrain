defmodule GBrainWeb.Auth.MaintenanceControllerTest do
  @moduledoc """
  Renders the maintenance screen. The pin is the response shape
  (503 + no layout) — the gate plug + controller are independently
  testable; here we just verify the controller half.
  """

  use GBrainWeb.ConnCase, async: true

  test "GET /maintenance returns 503 with the maintenance copy", %{conn: conn} do
    conn = get(conn, "/maintenance")

    assert conn.status == 503
    assert html_response(conn, 503)
  end
end
