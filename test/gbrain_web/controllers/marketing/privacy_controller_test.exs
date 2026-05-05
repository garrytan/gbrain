defmodule GBrainWeb.Marketing.PrivacyControllerTest do
  @moduledoc """
  /privacy is now a 301 to /trust/privacy. Existing inbound links,
  shared screenshots, and search-engine results need to keep
  resolving — this test locks the redirect target so the alias
  doesn't accidentally start 404'ing or pointing somewhere wrong.
  """
  use GBrainWeb.ConnCase, async: true

  test "GET /privacy 301s to /trust/privacy", %{conn: conn} do
    conn = get(conn, ~p"/privacy")
    assert conn.status == 301
    assert redirected_to(conn, 301) == "/trust/privacy"
  end
end
