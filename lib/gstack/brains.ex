defmodule GStack.Brains do
  @moduledoc """
  Brain tiers — the thing a user pays for.

  A brain is a sellable compute tier: machine size, Claude token budget,
  and a price. Lives on disk at `priv/brains/<id>/brain.md` with
  frontmatter for structured fields and a markdown body for marketing.

  Same compile-time catalog pattern as `GStack.Abilities`: the folder
  name is the id is the URL slug, `@external_resource` triggers
  recompilation on edits, and the catalog is baked into the binary.

  Each brain has a `stripe_lookup_key` derived from its id and price:
  `brain_starter_16900`. This key is used to find or create the
  corresponding Stripe Price at checkout time — no manual Stripe
  dashboard work needed.
  """

  alias GStack.Brains.Loader

  @type t :: %{
          id: String.t(),
          title: String.t(),
          tagline: String.t(),
          price_cents: integer(),
          price_dollars: String.t(),
          machine_ram_gb: integer(),
          claude_tokens_monthly: integer(),
          stripe_lookup_key: String.t(),
          body_md: String.t(),
          body_html: String.t(),
          source_path: Path.t()
        }

  @brains_glob Path.join([File.cwd!(), "priv", "brains", "*", "brain.md"])
  @brain_paths Path.wildcard(@brains_glob) |> Enum.sort()

  for path <- @brain_paths do
    @external_resource path
  end

  @brains Enum.map(@brain_paths, &Loader.parse!/1)

  @doc "All brain tiers, sorted by price (cheapest first)."
  @spec all() :: [t()]
  def all, do: @brains |> Enum.sort_by(& &1.price_cents)

  @doc "Fetch a brain tier by id. Returns nil if not found."
  @spec get(String.t() | atom()) :: t() | nil
  def get(id) when is_atom(id), do: get(Atom.to_string(id))

  def get(id) when is_binary(id),
    do: Enum.find(@brains, &(&1.id == id))

  @doc "The default (cheapest) brain tier."
  @spec default() :: t()
  def default, do: all() |> hd()
end
