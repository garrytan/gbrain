defmodule GBrainWeb.Marketing.RedirectControllerTest do
  use GBrainWeb.ConnCase, async: true

  test "GET /branding/graphics → 301 → /branding/plates/new", %{conn: conn} do
    conn = get(conn, "/branding/graphics")

    assert conn.status == 301
    assert redirected_to(conn, 301) == "/branding/plates/new"
  end
end
