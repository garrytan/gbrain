defmodule Sitepress.Site do
  @moduledoc """
  Defines a content site at compile time.

      defmodule MyApp.BrainDocs do
        use Sitepress.Site, root: "priv/content/docs/brain"
      end

  The macro scans `root` once at compile time via `Sitepress.Loader`,
  wires every file as an `@external_resource` (so edits trigger a
  recompile), and bakes the resulting `[Sitepress.Page.t()]` into the
  module as a private attribute.

  ## Generated API

  The using module gets these public functions:

  - `pages/0` — every page, sorted index-first then alphabetically by
    url_path.
  - `get/1` — fetch by url_path (`/setup`, `/img/logo.png`). Returns
    `nil` if missing. Trims `.md` from the lookup so `/setup.md`
    resolves to the same page as `/setup` (the controller decides
    whether to serve rendered HTML or raw markdown bytes).
  - `children/1` — pages whose parent_path equals the given path.
  - `siblings/1` — pages in the same folder as the given path
    (excluding the page itself).
  - `parent/1` — the parent page (`index.md` of the parent folder), or
    nil if at the root.

  ## Lookups are O(n)

  Sites are small (handfuls to maybe hundreds of pages). We don't
  build maps or indexes — `Enum.find/2` on a compile-time-frozen list
  is fine and keeps the macro simple. Revisit if you ever have >1k
  pages in one site (you won't).
  """

  alias Sitepress.Page

  @doc """
  Compile-time entry point for the `use Sitepress.Site` macro. Loads
  a site's pages from `root` and returns them in display order
  (root-index first, then index pages within their folders, then
  alphabetical by url_path).

  Lives on `Sitepress.Site` (an exported boundary module) so the
  macro expansion in the using module doesn't reference
  `Sitepress.Loader` (internal) directly. Callers should use
  `pages/0` on the generated site module, not this function.
  """
  @spec compile_pages(Path.t()) :: [Page.t()]
  def compile_pages(root) do
    root
    |> Sitepress.Loader.load()
    |> Enum.sort_by(fn p ->
      {(p.url_path == "/" && 0) || 1, (p.slug == "index" && 0) || 1, p.url_path}
    end)
  end

  defmacro __using__(opts) do
    root = Keyword.fetch!(opts, :root)

    quote bind_quoted: [root: root] do
      @sitepress_root Path.join([File.cwd!(), root])

      # `@external_resource` tells the compiler to recompile this
      # module when any of these files change. Without it, edits to
      # markdown content would be invisible until a clean rebuild.
      for path <- Path.wildcard(Path.join(@sitepress_root, "**/*")),
          not File.dir?(path) do
        @external_resource path
      end

      @sitepress_pages Sitepress.Site.compile_pages(@sitepress_root)

      @doc "All pages in this site, in display order."
      @spec pages() :: [Page.t()]
      def pages, do: @sitepress_pages

      @doc """
      Fetch a page by url_path. Strips a trailing `.md` from the
      lookup so `/foo.md` and `/foo` resolve identically.
      """
      @spec get(String.t()) :: Page.t() | nil
      def get(url_path) when is_binary(url_path) do
        bare = String.replace_suffix(url_path, ".md", "")
        Enum.find(@sitepress_pages, &(&1.url_path == bare))
      end

      @doc "Pages whose `parent_path` equals the given url_path."
      @spec children(String.t()) :: [Page.t()]
      def children(url_path) when is_binary(url_path) do
        Enum.filter(@sitepress_pages, &(&1.parent_path == url_path))
      end

      @doc """
      Pages in the same folder as the given url_path, excluding the
      page itself. Returns `[]` if the url_path isn't in this site.
      """
      @spec siblings(String.t()) :: [Page.t()]
      def siblings(url_path) when is_binary(url_path) do
        case get(url_path) do
          nil ->
            []

          %Page{parent_path: parent} ->
            Enum.filter(@sitepress_pages, fn p ->
              p.parent_path == parent and p.url_path != url_path
            end)
        end
      end

      @doc """
      Parent page (i.e. the `index.md` page one directory up). Nil if
      this url_path is at the root or doesn't exist.
      """
      @spec parent(String.t()) :: Page.t() | nil
      def parent(url_path) when is_binary(url_path) do
        case get(url_path) do
          nil -> nil
          %Page{parent_path: nil} -> nil
          %Page{parent_path: parent} -> Enum.find(@sitepress_pages, &(&1.url_path == parent))
        end
      end
    end
  end
end
