defmodule GBrain.Plans do
  @moduledoc """
  Plan tiers — the thing a user pays for.

  A plan is a sellable compute tier: machine size, Claude token budget,
  and a price. Lives on disk at `priv/plans/<id>/plan.md` with
  frontmatter for structured fields and a markdown body for marketing.

  Same compile-time catalog pattern as `GBrain.Abilities`: the folder
  name is the id is the URL slug, `@external_resource` triggers
  recompilation on edits, and the catalog is baked into the binary.

  Each plan has a `stripe_lookup_key` derived from its id and price:
  `plan_starter_16900`. This key is used to find or create the
  corresponding Stripe Price at checkout time — no manual Stripe
  dashboard work needed.
  """

  alias GBrain.Plans.Loader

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

  @plans_glob Path.join([File.cwd!(), "priv", "plans", "*", "plan.md"])
  @plan_paths Path.wildcard(@plans_glob) |> Enum.sort()

  for path <- @plan_paths do
    @external_resource path
  end

  @plans Enum.map(@plan_paths, &Loader.parse!/1)

  @doc "All plan tiers, sorted by price (cheapest first)."
  @spec all() :: [t()]
  def all, do: @plans |> Enum.sort_by(& &1.price_cents)

  @doc "Fetch a plan tier by id. Returns nil if not found."
  @spec get(String.t() | atom()) :: t() | nil
  def get(id) when is_atom(id), do: get(Atom.to_string(id))

  def get(id) when is_binary(id),
    do: Enum.find(@plans, &(&1.id == id))

  @doc "The default (cheapest) plan tier."
  @spec default() :: t()
  def default, do: all() |> hd()
end
