defmodule GBrainWeb.Marketing.InstallController do
  @moduledoc """
  Public "how to install gbrain to your dock or home screen" page.
  Static content. The actual PWA plumbing (manifest, icons, meta tags)
  lives in the root layout + `priv/static/manifest.webmanifest` +
  `priv/static/icons/*`.

  Regenerate icons with `mix gbrain.brand.icons` after editing the
  source mark.
  """

  use GBrainWeb, :controller

  def show(conn, _params) do
    render(conn, :show,
      page_title: "Install gbrain",
      og_description: "Pin gbrain to your dock or home screen for a faster path back in."
    )
  end
end
