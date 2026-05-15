defmodule Sitepress.Loader do
  @moduledoc """
  Internal: scans a root directory at compile time and produces a list
  of `Sitepress.Page` structs. Called by `Sitepress.Site`'s `use`
  macro; you shouldn't need to call this directly.

  Two file classes:

  - **Markdown** (`.md`, `.markdown`) — frontmatter parsed, body
    rendered to HTML. Slug + url_path strip the extension.
  - **Asset** (everything else) — bytes loaded as-is, content_type
    inferred via `MIME.from_path/1`. The filename keeps its extension
    in slug + url_path.

  URL paths use leading slash and forward slashes regardless of
  platform: `/setup`, `/img/logo.png`, `/` for the root index page.
  """

  alias Sitepress.{Markdown, Page}

  @markdown_extensions ~w(.md .markdown)

  @doc """
  Scan `root` and return all pages. Order is not guaranteed; callers
  sort by their own rules (typically index-first, then alphabetical
  by url_path).
  """
  @spec load(Path.t()) :: [Page.t()]
  def load(root) do
    root
    |> Path.expand()
    |> all_files()
    |> Enum.map(&load_one(root, &1))
  end

  defp all_files(root) do
    case File.ls(root) do
      {:ok, _} ->
        Path.wildcard(Path.join(root, "**/*"))
        |> Enum.reject(&File.dir?/1)

      {:error, _} ->
        # Missing root = empty site. Compile-time, not runtime — the
        # caller defined a Site against a path that doesn't exist;
        # that's a config bug we surface by returning [], so the
        # site is still queryable (and obviously empty).
        []
    end
  end

  defp load_one(root, path) do
    rel = relative_to(root, path)
    ext = Path.extname(rel)

    if ext in @markdown_extensions do
      load_markdown(path, rel)
    else
      load_asset(path, rel)
    end
  end

  defp load_markdown(source_path, rel_path) do
    content = File.read!(source_path)
    {frontmatter, body_md} = Markdown.parse!(source_path, content)
    body_html = Markdown.render!(body_md)
    slug = rel_path |> Path.basename() |> drop_md_extension()

    url_path = build_url_path(rel_path, slug)
    parent_path = compute_parent_path(url_path)

    %Page{
      url_path: url_path,
      slug: slug,
      parent_path: parent_path,
      kind: :markdown,
      title: Map.get(frontmatter, "title"),
      subtitle: Map.get(frontmatter, "subtitle"),
      author: Map.get(frontmatter, "author"),
      published_at: Map.get(frontmatter, "published_at"),
      updated_at: Map.get(frontmatter, "updated_at"),
      frontmatter: frontmatter,
      body_md: body_md,
      body_html: body_html,
      source_path: source_path
    }
  end

  defp load_asset(source_path, rel_path) do
    bytes = File.read!(source_path)
    slug = Path.basename(rel_path)
    url_path = build_url_path(rel_path, slug)
    parent_path = compute_parent_path(url_path)

    %Page{
      url_path: url_path,
      slug: slug,
      parent_path: parent_path,
      kind: :asset,
      bytes: bytes,
      content_type: MIME.from_path(rel_path),
      source_path: source_path
    }
  end

  defp drop_md_extension(name) do
    Enum.reduce(@markdown_extensions, name, fn ext, acc ->
      String.replace_suffix(acc, ext, "")
    end)
  end

  # `index.md` collapses to the parent directory's url_path. So
  # `/foo/index.md` → "/foo", and the top-level `index.md` → "/".
  defp build_url_path(rel_path, "index") do
    dir = rel_path |> Path.dirname() |> normalize_dirname()
    if dir == "", do: "/", else: "/" <> dir
  end

  defp build_url_path(rel_path, slug) do
    dir = rel_path |> Path.dirname() |> normalize_dirname()
    if dir == "", do: "/" <> slug, else: "/" <> dir <> "/" <> slug
  end

  defp normalize_dirname("."), do: ""
  defp normalize_dirname(dir), do: dir

  defp compute_parent_path("/"), do: nil

  defp compute_parent_path(url_path) do
    case Path.dirname(url_path) do
      "/" -> "/"
      dir -> dir
    end
  end

  defp relative_to(root, path) do
    root = Path.expand(root)
    full = Path.expand(path)
    Path.relative_to(full, root)
  end
end
