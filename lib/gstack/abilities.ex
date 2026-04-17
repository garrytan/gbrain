defmodule GStack.Abilities do
  @moduledoc """
  Pre-built, outcome-driven capabilities a gbrain can take on.

  An ability is the *result* a user wants, expressed in their language,
  paired with the channels it needs and the superhuman thing the brain
  will do once unlocked. Abilities — not channel grids — are the
  centerpiece of the product UI.

  Abilities live on disk at `priv/abilities/<id>/ability.md` — one folder
  per ability, frontmatter for structured fields, markdown body for prose
  and SEO. The folder name *is* the id, which *is* the URL slug. One
  string ties filesystem, URL, and data together.

  The files are read and parsed at compile time by
  `GStack.Abilities.Loader`, so editing an ability.md recompiles this
  module automatically. No database, no runtime IO — the catalog is data
  baked into the binary.

  Rules for ability copy (enforced in tests):
    * Title is an outcome ("Keep notes on people you talk to"), not a
      feature name ("People reflex").
    * No technical vocabulary (`reflex`, `skill`, `mcp`, `provision`,
      `slug`).
  """

  alias GStack.Channels
  alias GStack.Abilities.Loader

  @type channel_id :: String.t()

  @type t :: %{
          id: String.t(),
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

  # Compile-time load. `@external_resource` ensures any ability.md edit
  # triggers a recompile; the wildcard itself captures new/renamed folders
  # on the next compile.
  @abilities_glob Path.join([File.cwd!(), "priv", "abilities", "*", "ability.md"])
  @ability_paths Path.wildcard(@abilities_glob) |> Enum.sort()

  for path <- @ability_paths do
    @external_resource path
  end

  @abilities Enum.map(@ability_paths, &Loader.parse!/1)

  # The order we showcase abilities in. Picked by hand: the reveal is
  # strongest when the first thing a user sees is something they hadn't
  # imagined possible. Anything not listed falls to the bottom in load
  # order.
  @showcase_order ~w(
    people_notes
    meeting_prep
    signal_detection
    weekly_digest
    email_summaries
    conversation_tracker
    knowledge_from_notes
    ask_anything
  )

  @doc "All abilities, in display (showcase) order."
  @spec all() :: [t()]
  def all do
    by_id = Map.new(@abilities, &{&1.id, &1})
    ordered = @showcase_order |> Enum.map(&Map.get(by_id, &1)) |> Enum.reject(&is_nil/1)
    rest = Enum.reject(@abilities, &(&1.id in @showcase_order))
    ordered ++ rest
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
