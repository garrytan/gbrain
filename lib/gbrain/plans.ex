defmodule GBrain.Plans do
  @moduledoc """
  Plan tiers — the thing a user pays for.

  A plan is a sellable compute tier: a runtime image, a machine size,
  and a price. Lives on disk at `priv/plans/<id>/plan.md` with YAML
  frontmatter for structured config and a markdown body for marketing
  copy.

  Same compile-time catalog pattern as `GBrain.Abilities`: the folder
  name is the id is the URL slug, `@external_resource` triggers
  recompilation on edits, and the catalog is baked into the binary.

  ## Frontmatter shape

  Adapter-namespaced blocks make explicit which subsystem consumes
  each field — no shared keys, no semantic mangling between platforms:

      ---
      name: Explorer
      description: A brain sized for one person's regular use.

      stripe:
        lookup_key: plan_explorer_30000
        price_cents: 30000

      docker:
        image: registry.fly.io/gbrain-runtime-openclaw:abc123def

      fly:
        size: shared-cpu-2x
        memory_mb: 4096
        volume_gb: 1

      inference:
        threshold_cents: 10000
      ---

  Callers reach in via the corresponding nested key:
  `plan.stripe.lookup_key`, `plan.docker.image`, `plan.fly.size`,
  `plan.inference.threshold_cents`.
  Bumping a runtime image or repricing a tier is a plan PR.
  """

  alias GBrain.Plans.Loader

  @type t :: %{
          id: String.t(),
          name: String.t(),
          description: String.t(),
          stripe: %{
            lookup_key: String.t(),
            price_cents: integer(),
            price_dollars: String.t()
          },
          docker: %{image: String.t()},
          fly: %{
            size: String.t(),
            memory_mb: integer(),
            volume_gb: integer()
          },
          inference: %{threshold_cents: integer() | nil, bring_your_own_key: boolean()},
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
  def all, do: @plans |> Enum.sort_by(& &1.stripe.price_cents)

  @doc """
  Plans that are sold for money — the catalog the picker shows. Skips
  comp / internal tiers (priced at 0) that exist for the promo flow
  but aren't directly purchasable.
  """
  @spec sellable() :: [t()]
  def sellable, do: all() |> Enum.reject(&(&1.stripe.price_cents == 0))

  @doc "Fetch a plan tier by id. Returns nil if not found."
  @spec get(String.t() | atom()) :: t() | nil
  def get(id) when is_atom(id), do: get(Atom.to_string(id))

  def get(id) when is_binary(id),
    do: Enum.find(@plans, &(&1.id == id))

  @doc "The default (cheapest) sellable plan tier."
  @spec default() :: t()
  def default, do: sellable() |> hd()

  @doc """
  The resolved Docker image URL for a plan, after applying any
  target-level `runtime_image_overrides`. Plans hardcode the
  staging-org image (`registry.fly.io/gbrain-runtime-openclaw:latest`)
  in frontmatter because that's the only image staging machines can
  pull. Production runs in a different Fly org with its own private
  registry, so tenant machines there pull from
  `registry.fly.io/gbrain-runtime-openclaw-prod:latest` — the
  override map in `targets/production/manifest.exs` swaps the URL.

  Callers stamping `:image` on a tenant machine spec MUST go through
  this function, not `plan.docker.image` directly. Otherwise
  production tenants try to pull from staging's registry and fail
  authentication.
  """
  @spec docker_image(t()) :: String.t()
  def docker_image(%{docker: %{image: image}}) when is_binary(image) do
    Application.get_env(:gbrain, :runtime_image_overrides, %{})
    |> Map.get(image, image)
  end
end
