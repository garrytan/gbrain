defmodule GBrainWeb.Dev.ArticlesHTML do
  @moduledoc """
  HTML view for the dev article editor at `/dev/articles`. Compiled
  in every env so the module reference resolves; the *routes* that
  use it only mount when `:dev_routes` is true.
  """
  use GBrainWeb, :html

  embed_templates "articles_html/*"

  @doc "Public URL for an article (so the editor can link to the live page)."
  def public_url(slug), do: ~p"/articles/#{slug}"
end
