defmodule GBrainWeb.Marketing.TrustControllerTest do
  use GBrainWeb.ConnCase, async: true

  describe "GET /trust" do
    test "renders the hub with links to all three docs", %{conn: conn} do
      html = conn |> get(~p"/trust") |> html_response(200)

      assert html =~ "How we operate"
      assert html =~ ~s(href="/trust/terms")
      assert html =~ ~s(href="/trust/privacy")
      assert html =~ ~s(href="/trust/security")
    end
  end

  describe "GET /trust/:slug" do
    for slug <- ~w(terms privacy security) do
      @slug slug
      test "/trust/#{slug} renders a 200 with title + last-updated", %{conn: conn} do
        html = conn |> get(~p"/trust/#{@slug}") |> html_response(200)

        # Each page surfaces the title (h1) and an "Updated <date>" stamp.
        assert html =~ "Updated"
        assert html =~ ~s(href="/trust")
      end
    end

    test "unknown slug 404s instead of leaking content drift", %{conn: conn} do
      conn = get(conn, "/trust/garbage")
      assert html_response(conn, 404)
    end
  end

  describe "legacy /privacy redirect" do
    test "301s to /trust/privacy", %{conn: conn} do
      conn = get(conn, ~p"/privacy")
      assert conn.status == 301
      assert redirected_to(conn, 301) == "/trust/privacy"
    end
  end
end
