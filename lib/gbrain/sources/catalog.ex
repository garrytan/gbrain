defmodule GBrain.Sources.Catalog do
  @moduledoc """
  Compile-time loader for `priv/sources/*/source.md`. Same shape as
  `GBrain.Plans` and `GBrain.Abilities` — `@external_resource` so
  edits trigger recompilation, source list baked into the binary, no
  runtime filesystem hit.

  Edits to a source folder cause `GBrain.Sources.Catalog` (and only
  this module) to recompile; the rest of the app picks up the new
  catalog on the next boot.
  """

  alias GBrain.Sources.{Loader, Source}

  @sources_glob Path.join([File.cwd!(), "priv", "sources", "*", "source.md"])
  @source_paths Path.wildcard(@sources_glob) |> Enum.sort()

  for path <- @source_paths do
    @external_resource path
  end

  @sources Enum.map(@source_paths, &Loader.parse!/1)

  @doc "All sources, sorted by jurisdiction then body."
  @spec all() :: [Source.t()]
  def all, do: @sources |> Enum.sort_by(&{&1.jurisdiction, &1.body})

  @doc "Fetch a source by id (folder name)."
  @spec get(String.t() | atom()) :: Source.t() | nil
  def get(id) when is_atom(id), do: get(Atom.to_string(id))

  def get(id) when is_binary(id) do
    Enum.find(@sources, &(&1.id == id))
  end

  @doc "Sources scoped to a region tag."
  @spec by_region(String.t() | atom()) :: [Source.t()]
  def by_region(region) when is_atom(region), do: by_region(Atom.to_string(region))

  def by_region(region) when is_binary(region) do
    Enum.filter(@sources, &(&1.region == region))
  end
end
