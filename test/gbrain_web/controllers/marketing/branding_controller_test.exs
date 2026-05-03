defmodule GBrainWeb.Marketing.BrandingControllerTest do
  use GBrainWeb.ConnCase, async: true

  test "renders the branding page with the wordmark and download links", %{conn: conn} do
    html = conn |> get(~p"/branding") |> html_response(200)

    # The page is the press kit — wordmark image, font information, and
    # both formats of download. Asserting on each link path catches the
    # case where the static file gets renamed without updating the page.
    assert html =~ "Wordmark"
    assert html =~ "Fraunces"
    assert html =~ "Instrument Sans"
    assert html =~ ~s(href="/branding/gbrain-wordmark.svg")
    assert html =~ ~s(href="/branding/gbrain-wordmark.png")
    assert html =~ ~s(href="/branding/gbrain-wordmark-light.svg")
    assert html =~ ~s(href="/branding/gbrain-wordmark-light.png")
    # Each download link uses the `download` attribute so browsers save
    # the file instead of navigating to it.
    assert html =~ "download"
  end

  test "serves the wordmark SVG and PNG files", %{conn: conn} do
    for path <- [
          "/branding/gbrain-wordmark.svg",
          "/branding/gbrain-wordmark-light.svg",
          "/branding/gbrain-wordmark.png",
          "/branding/gbrain-wordmark-light.png"
        ] do
      conn = get(conn, path)
      assert conn.status == 200, "expected #{path} to serve, got #{conn.status}"
    end
  end

  test "links back home", %{conn: conn} do
    html = conn |> get(~p"/branding") |> html_response(200)
    assert html =~ ~s(href="/")
  end
end
