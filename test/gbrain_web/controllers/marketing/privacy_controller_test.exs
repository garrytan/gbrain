defmodule GBrainWeb.Marketing.PrivacyControllerTest do
  use GBrainWeb.ConnCase, async: true

  test "renders the privacy page with title and body", %{conn: conn} do
    conn = get(conn, ~p"/privacy")
    html = html_response(conn, 200)

    assert html =~ "How we handle your data"
    assert html =~ "Fly Machine"
    assert html =~ "Updated 2026-04-16"
  end

  test "includes the honest staff-access disclosure", %{conn: conn} do
    html = conn |> get(~p"/privacy") |> html_response(200)
    assert html =~ "We can access it"
    # We explicitly disclaim zero-knowledge / E2E encryption rather than
    # overclaim, so the page should contain that disclaimer.
    assert html =~ "not zero-knowledge"
    assert html =~ "not end-to-end encrypted"
  end

  test "links back home", %{conn: conn} do
    html = conn |> get(~p"/privacy") |> html_response(200)
    assert html =~ ~s(href="/")
  end
end
