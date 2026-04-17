defmodule GStack.Content do
  @moduledoc """
  Long-form content pages — privacy, terms, about — loaded from
  `priv/content/<slug>.md` at compile time.

  Same folder-as-inventory pattern as `GStack.Abilities`: frontmatter for
  structured fields (title, updated_at), markdown body for prose.
  `@external_resource` makes edits trigger a recompile, so legal revisions
  are a git diff, not a deploy-specific runtime operation.

  Unlike abilities, content pages live as single files (not folders) because
  they don't need sibling artifacts.
  """

  alias GStack.Content.Loader

  @type t :: %{
          id: String.t(),
          title: String.t(),
          subtitle: String.t(),
          updated_at: String.t(),
          body_md: String.t(),
          body_html: String.t(),
          source_path: Path.t()
        }

  @content_glob Path.join([File.cwd!(), "priv", "content", "*.md"])
  @content_paths Path.wildcard(@content_glob) |> Enum.sort()

  for path <- @content_paths do
    @external_resource path
  end

  @pages Enum.map(@content_paths, &Loader.parse!/1)

  @doc "All content pages, in id order."
  @spec all() :: [t()]
  def all, do: @pages

  @doc "Fetch a page by id (slug). Returns nil if not found."
  @spec get(String.t() | atom()) :: t() | nil
  def get(id) when is_atom(id), do: get(Atom.to_string(id))

  def get(id) when is_binary(id),
    do: Enum.find(@pages, &(&1.id == id))
end
