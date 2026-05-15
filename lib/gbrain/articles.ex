defmodule GBrain.Articles do
  @moduledoc """
  The gbrain.io blog, served at `/articles`. Posts live under
  `priv/content/articles/` as `.md` files with YAML frontmatter
  (`title`, `subtitle`, `author`, `published_at`).

  Adding a post = drop a `.md` file in `priv/content/articles/`. The
  filename's basename becomes the slug; `published_at` controls the
  order in the index and feed.

  Thin `use Sitepress.Site` wrapper — see
  [`packages/sitepress`](../../packages/sitepress/README.md) for the
  generated API. `published/0` is a small extension on top: every
  markdown page that has a `published_at`, newest first.
  """

  use Sitepress.Site, root: "priv/content/articles"

  alias Sitepress.Page

  @doc """
  Markdown pages with a `published_at`, sorted newest first. Drafts
  (no `published_at`) and assets are filtered out. This is the list
  the index and the RSS feed read from.
  """
  @spec published() :: [Page.t()]
  def published do
    pages()
    |> Enum.filter(fn
      %Page{kind: :markdown, published_at: <<_::binary>>} -> true
      _ -> false
    end)
    |> Enum.sort_by(& &1.published_at, :desc)
  end
end
