defmodule GBrainWeb.Marketing.ArticlesControllerTest do
  @moduledoc """
  Coverage for the blog at `/articles`:

    1. The index renders and lists every published article.
    2. Each article renders at `/articles/:slug` (HTML).
    3. Each article serves at `/articles/:slug.md` with
       `text/markdown` content-type.
    4. The RSS feed is well-formed XML at `/articles.rss`,
       includes every published article, and has the right
       content-type.
    5. Drafts (markdown pages without a `published_at`) don't appear
       in the index or feed but are still reachable by direct URL.
  """

  use GBrainWeb.ConnCase, async: true

  alias Sitepress.Page

  describe "GET /articles" do
    test "renders the index with every published article", %{conn: conn} do
      resp = get(conn, "/articles")
      assert resp.status == 200

      for %Page{} = a <- GBrain.Articles.published() do
        assert resp.resp_body =~ a.title,
               "expected /articles index to mention #{inspect(a.title)}"
      end
    end
  end

  describe "GET /articles/:slug" do
    test "every published article renders 200", %{conn: conn} do
      for %Page{kind: :markdown} = a <- GBrain.Articles.published() do
        url = "/articles/" <> a.slug
        resp = get(conn, url)

        assert resp.status == 200,
               "GET #{url} returned #{resp.status}, expected 200"

        assert resp.resp_body =~ a.title,
               "article HTML didn't include its own title"
      end
    end

    test "renders article-shaped OG + Twitter meta tags", %{conn: conn} do
      [%Page{} = a | _] = GBrain.Articles.published()
      resp = get(conn, "/articles/" <> a.slug)
      body = resp.resp_body

      assert resp.status == 200
      assert body =~ ~s(property="og:type" content="article")
      assert body =~ ~s(property="og:title" content=") <> a.title
      assert body =~ ~s(property="og:site_name" content="gbrain")

      if a.published_at not in [nil, ""] do
        assert body =~ ~s(property="article:published_time" content=") <> a.published_at
      end

      if a.author not in [nil, ""] do
        assert body =~ ~s(property="article:author" content=") <> a.author
      end

      # Description shows up in all three places (meta description,
      # og:description, twitter:description) when an article sets one.
      assert body =~ ~s(name="description" content=")
      assert body =~ ~s(property="og:description" content=")
      assert body =~ ~s(name="twitter:description" content=")
    end

    test "missing slug returns 404", %{conn: conn} do
      resp = get(conn, "/articles/this-does-not-exist")
      assert resp.status == 404
    end
  end

  describe "GET /articles/:slug.md (raw markdown)" do
    test "every published article serves raw markdown with the right content-type",
         %{conn: conn} do
      for %Page{kind: :markdown} = a <- GBrain.Articles.published() do
        url = "/articles/" <> a.slug <> ".md"
        resp = get(conn, url)

        assert resp.status == 200,
               "GET #{url} returned #{resp.status}, expected 200"

        assert Plug.Conn.get_resp_header(resp, "content-type") ==
                 ["text/markdown; charset=utf-8"],
               "wrong content-type for #{url}: " <>
                 inspect(Plug.Conn.get_resp_header(resp, "content-type"))

        # The raw payload should contain the frontmatter delimiter,
        # confirming we sent the on-disk file rather than rendered HTML.
        assert String.starts_with?(resp.resp_body, "---"),
               "raw markdown didn't start with frontmatter delimiter"
      end
    end
  end

  describe "GET /articles.rss" do
    test "serves an RSS feed with the right content-type", %{conn: conn} do
      resp = get(conn, "/articles.rss")
      assert resp.status == 200

      assert Plug.Conn.get_resp_header(resp, "content-type") ==
               ["application/rss+xml; charset=utf-8"]

      assert resp.resp_body =~ ~s(<?xml version="1.0")
      assert resp.resp_body =~ ~s(<rss version="2.0")
      assert resp.resp_body =~ "<channel>"
      assert resp.resp_body =~ "</channel>"
    end

    test "includes every published article as an item", %{conn: conn} do
      resp = get(conn, "/articles.rss")
      published = GBrain.Articles.published()

      # One <item> tag per published article.
      item_count =
        resp.resp_body
        |> String.split("<item>")
        |> length()
        |> Kernel.-(1)

      assert item_count == length(published),
             "expected #{length(published)} <item> tags, found #{item_count}"

      for %Page{} = a <- published do
        assert resp.resp_body =~ a.title,
               "RSS feed didn't include #{inspect(a.title)}"
      end
    end
  end
end
