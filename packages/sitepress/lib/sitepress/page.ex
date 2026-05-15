defmodule Sitepress.Page do
  @moduledoc """
  One file in a `Sitepress.Site`. Either a rendered markdown page
  (`kind: :markdown`, has frontmatter + `body_md` + `body_html`) or a
  passthrough asset (`kind: :asset`, raw `bytes`, detected
  `content_type`).

  Pages are immutable; a Site holds them all at compile time.
  """

  @type kind :: :markdown | :asset

  @type t :: %__MODULE__{
          # URL path within the site (e.g. "/setup", "/img/logo.png").
          # Always leading-slashed. "/" for the root index.
          url_path: String.t(),

          # Slug = url_path's basename without `.md`. `"index"` for
          # `index.md`; the bare filename for assets.
          slug: String.t(),

          # Parent directory's url_path. "/" for top-level pages.
          parent_path: String.t(),
          kind: kind(),

          # Markdown-only fields. nil for assets.
          title: String.t() | nil,
          subtitle: String.t() | nil,
          author: String.t() | nil,
          published_at: String.t() | nil,
          updated_at: String.t() | nil,
          frontmatter: map() | nil,
          body_md: String.t() | nil,
          body_html: String.t() | nil,

          # Asset-only fields. nil for markdown.
          bytes: binary() | nil,
          content_type: String.t() | nil,

          # Absolute path on disk at compile time. Kept for debug.
          source_path: Path.t()
        }

  defstruct url_path: nil,
            slug: nil,
            parent_path: nil,
            kind: nil,
            title: nil,
            subtitle: nil,
            author: nil,
            published_at: nil,
            updated_at: nil,
            frontmatter: nil,
            body_md: nil,
            body_html: nil,
            bytes: nil,
            content_type: nil,
            source_path: nil

  @doc "True if the page is markdown (has rendered HTML)."
  @spec markdown?(t()) :: boolean()
  def markdown?(%__MODULE__{kind: :markdown}), do: true
  def markdown?(_), do: false

  @doc "True if the page is a passthrough asset."
  @spec asset?(t()) :: boolean()
  def asset?(%__MODULE__{kind: :asset}), do: true
  def asset?(_), do: false
end
