defmodule GBrainWeb.Layouts.SocialMetaTest do
  @moduledoc """
  Locks in that the root layout emits the per-URL og:image and the
  summary_large_image twitter:card. Catches:

    * Someone deleting the meta tags during a layout refactor.
    * Path substitution drift (e.g. accidentally hardcoding `/` so
      every URL gets the homepage screenshot).

  We render through real GET requests rather than the layout in
  isolation because the conn-derived request_path is the whole point
  of the feature.
  """

  use GBrainWeb.ConnCase, async: true

  test "homepage emits og:image with the request path", %{conn: conn} do
    html = conn |> get(~p"/") |> html_response(200)

    assert html =~ ~s(<meta property="og:image" content="https://ugw44luu.ogplus.net/")
    assert html =~ ~s(<meta name="twitter:card" content="summary_large_image")
    assert html =~ ~s(<meta property="og:plus:viewport:width" content="800")
  end

  test "deeper paths get their own og:image URL", %{conn: conn} do
    html = conn |> get(~p"/trust/privacy") |> html_response(200)

    assert html =~
             ~s(<meta property="og:image" content="https://ugw44luu.ogplus.net/trust/privacy")
  end
end
