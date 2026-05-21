defmodule GBrainWeb.Marketing.DocsControllerTest do
  @moduledoc """
  Walks every page in every docs section and asserts:

    1. The rendered HTML URL returns 200.
    2. The raw-markdown URL (with `.md` suffix) returns 200 with
       `text/markdown` content-type.
    3. Every internal `<a href>` in the rendered HTML resolves to an
       existing page — i.e. clicking any link in the docs doesn't
       404. Links are resolved against the current page's URL using
       RFC 3986 semantics (`URI.merge/2`), which is exactly how a
       browser would resolve them.

  This catches the "relative link from `/docs/brain` resolves to
  `/docs/setup` instead of `/docs/brain/setup`" class of bugs, and
  any future drift in section nav / cross-page link surface.
  """

  use GBrainWeb.ConnCase, async: true

  # Every (section_name, site_module) pair this controller serves.
  # Mirrors `site_for/1` in `docs_controller.ex`; add a pair here when
  # adding a section.
  @sections [{"brain", GBrain.Docs.Brain}]

  describe "rendered HTML pages" do
    for {section, site} <- @sections do
      @section section
      @site site

      test "every #{section} page returns 200", %{conn: conn} do
        for page <- apply(@site, :pages, []), page.kind == :markdown do
          url = page_url(@section, page)
          response = get(conn, url)

          assert response.status == 200,
                 "GET #{url} returned #{response.status}, expected 200"
        end
      end
    end
  end

  describe "raw markdown" do
    for {section, site} <- @sections do
      @section section
      @site site

      test "every #{section} page has a working .md variant", %{conn: conn} do
        for page <- apply(@site, :pages, []), page.kind == :markdown do
          url = raw_md_url(@section, page)
          response = get(conn, url)

          assert response.status == 200,
                 "GET #{url} returned #{response.status}, expected 200"

          assert Plug.Conn.get_resp_header(response, "content-type") ==
                   ["text/markdown; charset=utf-8"],
                 "GET #{url} returned wrong content-type: " <>
                   inspect(Plug.Conn.get_resp_header(response, "content-type"))
        end
      end
    end
  end

  describe "internal links resolve" do
    test "every <a href> in rendered HTML lands on a 200", %{conn: conn} do
      broken =
        for {section, site} <- @sections,
            page <- apply(site, :pages, []),
            page.kind == :markdown,
            current_url = page_url(section, page),
            html = page_html(conn, current_url),
            href <- extract_hrefs(html),
            internal_url = resolve_internal(current_url, href),
            internal_url != nil,
            link_status(conn, internal_url) != 200 do
          {current_url, href, internal_url, link_status(conn, internal_url)}
        end

      assert broken == [],
             """
             Broken internal links in docs:

             #{Enum.map_join(broken, "\n", fn {from, href, resolved, status} -> "  #{from} → href=#{inspect(href)} → #{resolved} (status #{status})" end)}
             """
    end
  end

  describe "404 paths" do
    test "unknown section → 404", %{conn: conn} do
      conn = get(conn, "/docs/totally-unknown")
      assert response(conn, 404)
    end

    test "unknown page within a real section → 404", %{conn: conn} do
      conn = get(conn, "/docs/brain/this-page-does-not-exist")
      assert response(conn, 404)
    end

    test "unknown page with .md suffix → 404 (not a 500 from raw-markdown branch)",
         %{conn: conn} do
      conn = get(conn, "/docs/brain/does-not-exist.md")
      assert response(conn, 404)
    end
  end

  # ── helpers ──────────────────────────────────────────────────────

  defp page_url(section, %Sitepress.Page{url_path: "/"}), do: "/docs/#{section}"

  defp page_url(section, %Sitepress.Page{url_path: url_path}) do
    "/docs/#{section}" <> url_path
  end

  defp raw_md_url(section, %Sitepress.Page{url_path: "/"} = _page),
    do: "/docs/#{section}/index.md"

  defp raw_md_url(section, %Sitepress.Page{url_path: url_path}),
    do: "/docs/#{section}" <> url_path <> ".md"

  defp page_html(conn, url) do
    response = get(conn, url)

    case response.status do
      200 -> response.resp_body
      _ -> ""
    end
  end

  # Earmark output is well-formed HTML — a simple href-attr regex is
  # plenty for finding the link surface. No Floki dep needed.
  defp extract_hrefs(html) do
    Regex.scan(~r/<a\s[^>]*href="([^"]+)"/, html)
    |> Enum.map(fn [_full, href] -> href end)
  end

  # Decide whether an href is internal (should resolve to 200) or
  # external/anchor (skip). Returns the resolved internal URL, or nil
  # for skip.
  #
  # Skip cases:
  #   - external schemes (http://, https://, mailto:, etc.)
  #   - bare anchors (#…)
  #   - app routes outside the docs surface (those have their own
  #     tests; we'd false-positive against them if a docs page links
  #     to /workspace/foo when /workspace requires auth)
  defp resolve_internal(current_url, href) do
    cond do
      String.starts_with?(href, "http://") -> nil
      String.starts_with?(href, "https://") -> nil
      String.starts_with?(href, "mailto:") -> nil
      String.starts_with?(href, "#") -> nil
      true -> resolve_to_docs(current_url, href)
    end
  end

  # URI.merge/2 requires an absolute URI on the left, so we wrap our
  # path with a stub host before merging, then strip the host back
  # off. Same RFC 3986 semantics a browser would apply.
  defp resolve_to_docs(current_url, href) do
    resolved =
      "http://example.test"
      |> URI.merge(current_url)
      |> URI.merge(href)
      |> Map.put(:fragment, nil)
      |> Map.put(:scheme, nil)
      |> Map.put(:host, nil)
      |> Map.put(:authority, nil)
      |> Map.put(:userinfo, nil)
      |> Map.put(:port, nil)
      |> to_string()

    if String.starts_with?(resolved, "/docs/") do
      resolved
    else
      nil
    end
  end

  defp link_status(conn, url) do
    get(conn, url).status
  end
end
