defmodule GBrain.Abilities do
  @moduledoc """
  Pre-built, outcome-driven capabilities a harness can take on.

  An ability is the *result* a user wants, expressed in their language,
  paired with the channels it needs and the superhuman thing the harness
  will do once unlocked. Abilities — not channel grids — are the
  centerpiece of the product UI.

  Abilities live on disk under a two-level layout:

      priv/abilities/
      ├── <category>.md                    # category metadata + prose
      └── <category>/<id>/ability.md       # one folder per ability

  The folder name *is* the ability id, which *is* the URL slug. The
  grandparent folder is the category. Category ids are globally unique;
  ability ids are too (we don't need category scoping to address an
  ability, which keeps URLs flat at `/abilities/:id`).

  The files are read and parsed at compile time by
  `GBrain.Abilities.Loader`, so editing any ability.md or category .md
  recompiles this module automatically. No database, no runtime IO —
  the catalog is data baked into the binary.

  Rules for ability copy (enforced in tests):
    * Title is an outcome ("Keep notes on people you talk to"), not a
      feature name ("People reflex").
    * No technical vocabulary (`reflex`, `skill`, `mcp`, `provision`,
      `slug`).
  """

  alias GBrain.Channels
  alias GBrain.Abilities.Loader

  @type channel_id :: String.t()

  @type t :: %{
          id: String.t(),
          category_id: String.t(),
          title: String.t(),
          subtitle: String.t(),
          tagline: String.t(),
          ornament: String.t(),
          time_to_first_value: String.t(),
          required_channels: [channel_id()],
          body_md: String.t(),
          body_html: String.t(),
          source_path: Path.t()
        }

  @type category :: %{
          id: String.t(),
          title: String.t(),
          subtitle: String.t(),
          tagline: String.t(),
          ornament: String.t(),
          position: integer(),
          body_md: String.t(),
          body_html: String.t(),
          source_path: Path.t()
        }

  # Compile-time load. `@external_resource` ensures any ability.md edit
  # triggers a recompile; the wildcard itself captures new/renamed
  # folders on the next compile.
  @abilities_glob Path.join([File.cwd!(), "priv", "abilities", "*", "*", "ability.md"])
  @categories_glob Path.join([File.cwd!(), "priv", "abilities", "*.md"])

  @ability_paths Path.wildcard(@abilities_glob) |> Enum.sort()
  @category_paths Path.wildcard(@categories_glob) |> Enum.sort()

  for path <- @ability_paths ++ @category_paths do
    @external_resource path
  end

  @abilities Enum.map(@ability_paths, &Loader.parse!/1)
  @categories Enum.map(@category_paths, &Loader.parse_category!/1)

  # The order we showcase abilities in. Picked by hand: the reveal is
  # strongest when the first thing a user sees is something they hadn't
  # imagined possible. Anything not listed falls to the bottom in load
  # order.
  @showcase_order ~w(
    people-notes
    meeting-prep
    signal-detection
    weekly-digest
    email-summaries
    conversation-tracker
    knowledge-from-notes
    ask-anything
  )

  # The lineup shown on the public landing page, grouped by category
  # via `team_by_category/0`. Category order comes from each category's
  # frontmatter `position`; within a category, ability order follows
  # this list.
  #
  # The reporting cluster (first 12) is deliberately interleaved by
  # vertical — if the top row reads as gov/editorial only, prospects
  # pattern-match this as a civics site instead of a general-purpose
  # team harness.
  @team_showcase ~w(
    rules-committee-digest
    competitor-product-watch
    real-estate-alerts
    court-filing-watch
    sec-filing-watch
    government-meeting-watch
    press-mention-watch
    rfp-procurement-watch
    academic-paper-watch
    regulatory-docket-watch
    grant-funding-watch
    campaign-finance-watch
    dossier-on-demand
    catch-me-up
    people-notes
    meeting-prep
    signal-detection
    weekly-digest
    email-summaries
    conversation-tracker
    knowledge-from-notes
    ask-anything
  )

  @doc "All abilities, in display (showcase) order."
  @spec all() :: [t()]
  def all do
    by_id = Map.new(@abilities, &{&1.id, &1})
    ordered = @showcase_order |> Enum.map(&Map.get(by_id, &1)) |> Enum.reject(&is_nil/1)
    rest = Enum.reject(@abilities, &(&1.id in @showcase_order))
    ordered ++ rest
  end

  @doc """
  The team-audience abilities featured on the public landing page, in
  pitch order. Excludes parked personal-harness abilities.
  """
  @spec team() :: [t()]
  def team do
    by_id = Map.new(@abilities, &{&1.id, &1})
    @team_showcase |> Enum.map(&Map.get(by_id, &1)) |> Enum.reject(&is_nil/1)
  end

  @doc "All categories, ordered by their frontmatter `position`."
  @spec categories() :: [category()]
  def categories do
    Enum.sort_by(@categories, & &1.position)
  end

  @doc "Fetch a category by id. Returns nil if not found."
  @spec category(String.t() | atom()) :: category() | nil
  def category(id) when is_atom(id), do: category(Atom.to_string(id))

  def category(id) when is_binary(id),
    do: Enum.find(@categories, &(&1.id == id))

  @doc """
  The team landing lineup, grouped by category and ordered by category
  position. Returns a list of `{category, abilities}` tuples. Categories
  with no team abilities are omitted so the landing doesn't render
  empty headings.
  """
  @spec team_by_category() :: [{category(), [t()]}]
  def team_by_category do
    by_category = Enum.group_by(team(), & &1.category_id)

    categories()
    |> Enum.map(&{&1, Map.get(by_category, &1.id, [])})
    |> Enum.reject(fn {_cat, abilities} -> abilities == [] end)
  end

  @doc "Fetch an ability by id (string). Returns nil if not found."
  @spec get(String.t() | atom()) :: t() | nil
  def get(id) when is_atom(id), do: get(Atom.to_string(id))

  def get(id) when is_binary(id),
    do: Enum.find(@abilities, &(&1.id == id))

  @doc """
  Split abilities into `{ready, needs_connections}` given a tenant's
  connected channels map. An ability is "ready" when every channel it
  needs is connected (or it has no requirements).
  """
  @spec split_by_readiness(map()) :: {[t()], [t()]}
  @spec split_by_readiness([t()], map()) :: {[t()], [t()]}
  def split_by_readiness(connected) when is_map(connected),
    do: split_by_readiness(all(), connected)

  def split_by_readiness(abilities, connected) when is_list(abilities) do
    Enum.split_with(abilities, &ready?(&1, connected))
  end

  @doc "True iff every required channel is connected."
  @spec ready?(t(), map()) :: boolean()
  def ready?(%{required_channels: required}, connected) do
    Enum.all?(required, &Channels.connected?(connected, &1))
  end

  @doc "Channels still needed to unlock this ability."
  @spec missing_channels(t(), map()) :: [channel_id()]
  def missing_channels(%{required_channels: required}, connected) do
    Enum.reject(required, &Channels.connected?(connected, &1))
  end

  @doc """
  The single best "start here" ability given a user's connections:
    * a ready ability (in showcase order) if anything has its channels met;
    * otherwise the nearly-ready ability with the fewest missing channels.
  """
  @spec primary_next_step(map()) :: t()
  def primary_next_step(connected) when is_map(connected) do
    {ready, needs} = split_by_readiness(all(), connected)

    case ready do
      [r | _] -> r
      [] -> Enum.min_by(needs, &length(missing_channels(&1, connected)))
    end
  end
end
