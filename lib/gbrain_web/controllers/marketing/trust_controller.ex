defmodule GBrainWeb.Marketing.TrustController do
  @moduledoc """
  `/trust` and `/trust/:slug` — the legal + security hub.

  The hub (`index/2`) is a small hardcoded list of the three trust
  docs; we don't drive it from a content file because it's nav, not
  content. Each `show/2` page is a markdown file under
  `priv/content/<slug>.md` loaded through `GBrain.Content`.

  Slugs are pinned to a known set so `/trust/<garbage>` 404s instead
  of leaking content drift. Add a slug here when adding a new trust
  page (and the matching `priv/content/<slug>.md`).
  """

  use GBrainWeb, :controller

  alias GBrain.Content

  @known_slugs ~w(terms privacy security)

  def index(conn, _params) do
    docs =
      Enum.map(@known_slugs, fn slug ->
        page = Content.get(slug)
        %{slug: slug, title: page.title, subtitle: page.subtitle, updated_at: page.updated_at}
      end)

    render(conn, :index, docs: docs, page_title: "Trust")
  end

  def show(conn, %{"slug" => slug}) when slug in @known_slugs do
    case Content.get(slug) do
      nil -> not_found(conn)
      page -> render(conn, :show, page: page, slug: slug, page_title: page.title)
    end
  end

  def show(conn, _params), do: not_found(conn)

  defp not_found(conn) do
    conn
    |> put_status(:not_found)
    |> put_view(GBrainWeb.ErrorHTML)
    |> render("404.html")
  end
end
