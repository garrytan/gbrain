defmodule MinistryRedirectControllerTest do
  use GBrainWeb.ConnCase, async: true

  test "/admin redirects to /ministry", %{conn: conn} do
    conn = get(conn, "/admin")
    assert conn.status == 301
    assert redirected_to(conn, 301) == "/ministry"
  end

  test "/admin/inference redirects to /ministry/inference", %{conn: conn} do
    conn = get(conn, "/admin/inference")
    assert conn.status == 301
    assert redirected_to(conn, 301) == "/ministry/inference"
  end

  test "/admin/harnesses/42/activity redirects to /ministry/harnesses/42/activity", %{conn: conn} do
    conn = get(conn, "/admin/harnesses/42/activity")
    assert conn.status == 301
    assert redirected_to(conn, 301) == "/ministry/harnesses/42/activity"
  end

  test "preserves query string", %{conn: conn} do
    conn = get(conn, "/admin/inference?window=24h")
    assert redirected_to(conn, 301) == "/ministry/inference?window=24h"
  end
end
