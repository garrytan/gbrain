defmodule GBrainWeb.Marketing.ArticlesController do
  @moduledoc """
  The gbrain.io blog at `/articles`. Backed by the `GBrain.Articles`
  Sitepress site (markdown files under `priv/content/articles/`).

  ## URLs

    - `/articles` — index, every published post newest-first.
    - `/articles/:slug` — rendered article with byline + publish date.
    - `/articles/:slug.md` — raw markdown bytes
      (`text/markdown; charset=utf-8`).
    - `/articles.rss` — RSS 2.0 feed of published posts.

  Drafts (frontmatter without a `published_at`) are reachable by
  direct URL but absent from the index and the feed. That's the
  preview surface for writers.
  """

  use GBrainWeb, :controller

  alias Sitepress.Page

  @doc "Blog index — list of published articles, newest first."
  def index(conn, _params) do
    conn
    |> assign(:page_title, "Articles")
    |> assign(:og_title, "Articles · gbrain")
    |> assign(
      :og_description,
      "Updates, ideas, and product notes from the team building gbrain."
    )
    |> assign(:articles, GBrain.Articles.published())
    |> put_view(GBrainWeb.Marketing.ArticlesHTML)
    |> render(:index)
  end

  @doc "A single article. `:slug` may carry a trailing `.md` for raw markdown."
  def show(conn, %{"slug" => slug}) do
    {lookup_slug, raw_markdown?} = pop_md_suffix(slug)

    case GBrain.Articles.get("/" <> lookup_slug) do
      %Page{kind: :markdown} = article when raw_markdown? ->
        serve_raw_markdown(conn, article)

      %Page{kind: :markdown} = article ->
        render_article(conn, article)

      %Page{kind: :asset} = asset ->
        serve_asset(conn, asset)

      _ ->
        not_found(conn)
    end
  end

  @doc "RSS 2.0 feed at `/articles.rss`."
  def rss(conn, _params) do
    conn
    |> put_resp_content_type("application/rss+xml", "utf-8")
    |> send_resp(:ok, build_rss(GBrain.Articles.published()))
  end

  defp pop_md_suffix(slug) do
    case String.replace_suffix(slug, ".md", "") do
      ^slug -> {slug, false}
      stripped -> {stripped, true}
    end
  end

  defp render_article(conn, %Page{} = article) do
    conn
    |> put_view(GBrainWeb.Marketing.ArticlesHTML)
    |> assign(:page_title, article.title || "Article")
    |> assign(:og_title, article.title || "Article")
    |> assign(:og_type, "article")
    |> assign(:og_description, article_description(article))
    |> assign(:article_published_at, article.published_at)
    |> assign(:article_author, article.author)
    |> assign(:article, article)
    |> render(:show)
  end

  # Description for OG / Twitter / <meta name="description">. Subtitle is
  # already the dek the author wrote — use it verbatim when present.
  # Otherwise build an excerpt from the rendered body, stripped of HTML
  # and clamped so the social preview doesn't truncate mid-word.
  defp article_description(%Page{subtitle: s}) when is_binary(s) and s != "", do: s

  defp article_description(%Page{body_html: html}) do
    text =
      (html || "")
      |> String.replace(~r/<[^>]+>/, " ")
      |> String.replace(~r/\s+/, " ")
      |> String.trim()

    if String.length(text) <= 200 do
      text
    else
      text
      |> String.slice(0, 197)
      |> String.replace(~r/\s+\S*\z/, "")
      |> Kernel.<>("…")
    end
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

  # ── RSS 2.0 build ────────────────────────────────────────────────

  defp build_rss(articles) do
    base = GBrainWeb.Endpoint.url()
    now_rfc822 = rfc822_now()

    items =
      Enum.map_join(articles, "\n", fn %Page{} = a ->
        article_url = base <> "/articles/" <> a.slug

        """
            <item>
              <title>#{xml_escape(a.title || a.slug)}</title>
              <link>#{xml_escape(article_url)}</link>
              <guid isPermaLink="true">#{xml_escape(article_url)}</guid>
              <pubDate>#{xml_escape(rfc822(a.published_at))}</pubDate>
        #{author_tag(a)}      <description>#{xml_escape(a.subtitle || strip_html(a.body_html))}</description>
              <content:encoded><![CDATA[#{a.body_html || ""}]]></content:encoded>
            </item>
        """
      end)

    """
    <?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"
         xmlns:content="http://purl.org/rss/1.0/modules/content/"
         xmlns:atom="http://www.w3.org/2005/Atom"
         xmlns:dc="http://purl.org/dc/elements/1.1/">
      <channel>
        <title>gbrain.io</title>
        <link>#{xml_escape(base <> "/articles")}</link>
        <atom:link href="#{xml_escape(base <> "/articles.rss")}" rel="self" type="application/rss+xml" />
        <description>Updates, ideas, and product notes from the team building gbrain.</description>
        <language>en-us</language>
        <lastBuildDate>#{xml_escape(now_rfc822)}</lastBuildDate>
    #{items}  </channel>
    </rss>
    """
  end

  defp author_tag(%Page{author: nil}), do: ""
  defp author_tag(%Page{author: ""}), do: ""

  defp author_tag(%Page{author: author}) do
    "      <dc:creator>#{xml_escape(author)}</dc:creator>\n"
  end

  defp xml_escape(nil), do: ""

  defp xml_escape(value) when is_binary(value) do
    value
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
    |> String.replace("'", "&#39;")
  end

  defp strip_html(nil), do: ""

  defp strip_html(html) do
    html
    |> String.replace(~r/<[^>]+>/, "")
    |> String.replace(~r/\s+/, " ")
    |> String.trim()
    |> String.slice(0, 280)
  end

  # Parse the frontmatter `published_at` (ISO-8601 date or datetime) into
  # an RFC 822 timestamp for RSS. Falls back to a fixed midnight UTC if
  # only a date was supplied; falls back to "now" if the value is bad.
  defp rfc822(nil), do: rfc822_now()
  defp rfc822(""), do: rfc822_now()

  defp rfc822(value) when is_binary(value) do
    cond do
      match?({:ok, _, _}, DateTime.from_iso8601(value)) ->
        {:ok, dt, _} = DateTime.from_iso8601(value)
        Calendar.strftime(dt, "%a, %d %b %Y %H:%M:%S +0000")

      match?({:ok, _}, Date.from_iso8601(value)) ->
        {:ok, d} = Date.from_iso8601(value)
        {:ok, dt} = DateTime.new(d, ~T[00:00:00], "Etc/UTC")
        Calendar.strftime(dt, "%a, %d %b %Y %H:%M:%S +0000")

      true ->
        rfc822_now()
    end
  end

  defp rfc822_now do
    Calendar.strftime(DateTime.utc_now(), "%a, %d %b %Y %H:%M:%S +0000")
  end
end
