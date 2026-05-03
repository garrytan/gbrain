defmodule GBrainWeb.Marketing.BrandingController do
  @moduledoc """
  Public brand assets page. Shows the gbrain wordmark, the typography
  it's built on, the usage rules, and download links to the SVG/PNG
  served from `priv/static/branding/`.

  Static content; no LiveView, no DB. Regenerate the wordmark assets
  with `node scripts/branding/generate.mjs` after changing the source
  font or typography rules.
  """

  use GBrainWeb, :controller

  def show(conn, _params) do
    render(conn, :show, page_title: "Brand")
  end
end
