defmodule Sitepress do
  use Boundary, top_level?: true, deps: [], exports: [Site, Page]

  @moduledoc """
  Folder-of-files → navigable site, Elixir-flavored.

  Each `use Sitepress.Site` definition compiles a single content root
  (a directory under `priv/content/...`) into a queryable inventory of
  pages and assets. Markdown pages get YAML frontmatter parsed + body
  rendered to HTML at compile time; non-markdown files (PNG, JPG,
  binaries) pass through with their original bytes and detected
  content-type. `@external_resource` ties recompiles to file edits so
  there's no runtime filesystem dance.

  ## Defining a site

      defmodule MyApp.BrainDocs do
        use Sitepress.Site, root: "priv/content/docs/brain"
      end

  ## Reading from a site

      MyApp.BrainDocs.pages()
      MyApp.BrainDocs.get("/setup")            # by url-path
      MyApp.BrainDocs.children("/")            # direct children of root
      MyApp.BrainDocs.siblings("/setup")       # pages in the same folder
      MyApp.BrainDocs.parent("/setup")         # parent page (index.md of parent dir)

  ## Multiple sites per project

  A project can define more than one site by defining more than one
  module. Each is independent — different root, different inventory,
  different traversal scope. There's no global registry.

  ## Inspiration

  Loosely modeled on [Sitepress](https://sitepress.cc/) for Ruby —
  same folder-as-content philosophy, same frontmatter convention. The
  Elixir implementation differs in shape (compile-time inventory via
  macros + `@external_resource`, no live filesystem traversal), but
  the mental model is the same.
  """
end
