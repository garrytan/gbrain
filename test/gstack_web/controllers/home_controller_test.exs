defmodule GStackWeb.HomeControllerTest do
  use GStackWeb.ConnCase, async: true

  import GStack.TestHelpers

  alias GStackWeb.Plugs.CurrentTenant

  test "renders the hero headline and value prop", %{conn: conn} do
    conn = get(conn, ~p"/")
    html = html_response(conn, 200)

    assert html =~ "A brain that remembers"
    assert html =~ "Reads what you read"
  end

  test "lists abilities with titles and taglines", %{conn: conn} do
    conn = get(conn, ~p"/")
    html = html_response(conn, 200)

    assert html =~ "Keep notes on everyone you talk to"
    assert html =~ "Your inbox and calendar, read between the lines"
    assert html =~ "Ask your brain anything"
    assert html =~ "A weekly digest of what you learned"
  end

  test "each ability links to its own page", %{conn: conn} do
    conn = get(conn, ~p"/")
    html = html_response(conn, 200)
    assert html =~ ~s(href="/abilities/people_notes")
    assert html =~ ~s(href="/abilities/ask_anything")
  end

  test "logged-in user sees 'Your brain' link instead of start from scratch", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "has-brain"})

    html =
      conn
      |> Plug.Test.init_test_session(%{})
      |> CurrentTenant.put_current_tenant(tenant)
      |> get(~p"/")
      |> html_response(200)

    assert html =~ "Your brain"
    assert html =~ ~s(href="/brain")
  end

  test "footer links to the privacy page", %{conn: conn} do
    html = conn |> get(~p"/") |> html_response(200)
    assert html =~ ~s(href="/privacy")
    assert html =~ "How we handle your data"
  end

  test "does not leak technical vocabulary to the landing page", %{conn: conn} do
    conn = get(conn, ~p"/")
    lower = html_response(conn, 200) |> String.downcase()

    for word <- ~w(provisioning machine_id reflex mcp adapter) do
      refute String.contains?(lower, word),
             "landing page leaked technical word: #{word}"
    end
  end

  test "logged-in user can still view the homepage (no redirect)", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "already-here"})

    conn =
      conn
      |> Plug.Test.init_test_session(%{})
      |> CurrentTenant.put_current_tenant(tenant)
      |> get(~p"/")

    html = html_response(conn, 200)
    assert html =~ "A brain that remembers"
  end
end
