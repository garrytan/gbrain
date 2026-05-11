defmodule GBrainWeb.Marketing.DocsController do
  @moduledoc """
  Serves customer-facing documentation pages from a Sitepress site.

  Currently mounted at `/docs/brain` against `GBrain.Docs.Brain`. To
  add another doc section (e.g. `/docs/harness`), add a new
  `GBrain.Docs.<section>` site module, add a clause to `site_for/1`,
  and add the route to `router.ex`.

  ## URL behavior

    - `/docs/brain` → renders the section's `index.md` page.
    - `/docs/brain/setup` → renders `priv/content/docs/brain/setup.md`
      as HTML, with the marketing layout.
    - `/docs/brain/setup.md` → serves the raw markdown bytes with
      `text/markdown; charset=utf-8`. Useful for LLM fetchers that
      want the source rather than rendered HTML.
    - `/docs/brain/<binary-asset>` → serves the bytes verbatim with
      `MIME.from_path/1`'s content-type.

  Missing pages 404.
  """

  use GBrainWeb, :controller

  alias Sitepress.Page

  @doc "Section landing page (renders the section's `index.md`)."
  def section(conn, %{"section" => section}) do
    case site_for(section) do
      nil ->
        not_found(conn)

      site ->
        case apply(site, :get, ["/"]) do
          %Page{} = page ->
            render_markdown_page(conn, section, page, site)

          nil ->
            not_found(conn)
        end
    end
  end

  @doc "Individual page (rendered HTML, raw markdown, or asset bytes)."
  def show(conn, %{"section" => section, "path" => path_segments})
      when is_list(path_segments) do
    case site_for(section) do
      nil ->
        not_found(conn)

      site ->
        {url_path, raw_markdown?} = build_url_path(path_segments)

        case apply(site, :get, [url_path]) do
          %Page{kind: :markdown} = page when raw_markdown? ->
            serve_raw_markdown(conn, page)

          %Page{kind: :markdown} = page ->
            render_markdown_page(conn, section, page, site)

          %Page{kind: :asset} = page ->
            serve_asset(conn, page)

          nil ->
            not_found(conn)
        end
    end
  end

  # Sections this controller serves. Add a clause to register a new
  # docs site; the route in `router.ex` only needs the `:section`
  # name to match.
  defp site_for("brain"), do: GBrain.Docs.Brain
  defp site_for(_), do: nil

  # Path segments come in unencoded from Phoenix. The last segment
  # may carry a `.md` suffix — strip it and return `{url_path,
  # raw_markdown?}`. URL paths are always leading-slashed.
  #
  # `index` is special: `Sitepress.Loader` collapses `<dir>/index.md`
  # to the parent dir's url_path (`/` for the top-level index), so we
  # mirror that collapse on the way in. `/docs/brain/index.md` looks
  # up `/`; `/docs/brain/sub/index.md` looks up `/sub`.
  defp build_url_path(segments) do
    {raw_markdown?, segments} = pop_md_suffix(segments)
    segments = drop_trailing_index(segments)

    url_path =
      case segments do
        [] -> "/"
        _ -> "/" <> Enum.join(segments, "/")
      end

    {url_path, raw_markdown?}
  end

  defp pop_md_suffix([]), do: {false, []}

  defp pop_md_suffix(segments) do
    {leading, [last]} = Enum.split(segments, -1)

    case String.replace_suffix(last, ".md", "") do
      ^last -> {false, segments}
      stripped -> {true, leading ++ [stripped]}
    end
  end

  defp drop_trailing_index([]), do: []

  defp drop_trailing_index(segments) do
    case Enum.split(segments, -1) do
      {leading, ["index"]} -> leading
      _ -> segments
    end
  end

  defp render_markdown_page(conn, section, %Page{} = page, site) do
    conn
    |> put_view(GBrainWeb.Marketing.DocsHTML)
    |> assign(:page_title, page.title || "Docs")
    |> assign(:section, section)
    |> assign(:page, page)
    |> assign(:section_pages, apply(site, :pages, []))
    |> render(:show)
  end

  defp serve_raw_markdown(conn, %Page{body_md: body_md, source_path: src}) do
    bytes =
      case File.read(src) do
        {:ok, raw} -> raw
        _ -> body_md || ""
      end

    conn
    |> put_resp_content_type("text/markdown", "utf-8")
    |> send_resp(:ok, bytes)
  end

  defp serve_asset(conn, %Page{bytes: bytes, content_type: content_type}) do
    conn
    |> put_resp_content_type(content_type || "application/octet-stream")
    |> send_resp(:ok, bytes)
  end

  defp not_found(conn) do
    conn
    |> put_status(:not_found)
    |> put_view(GBrainWeb.ErrorHTML)
    |> render("404.html")
  end
end
