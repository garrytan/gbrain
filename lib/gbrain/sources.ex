defmodule GBrain.Sources do
  @moduledoc """
  Civic source catalog + per-portal adapters.

  A **source** is one government body (a city council, a planning
  commission, a county board of supervisors) on one portal system
  (Legistar, Granicus, CivicClerk, …). Sources live on disk under
  `priv/sources/<id>/source.md` — same compile-time catalog pattern
  as `GBrain.Plans` and `GBrain.Abilities`.

  Adapters do the actual fetching. They speak a uniform behaviour
  (`GBrain.Sources.Adapter`) so the rest of the system doesn't care
  whether SF Board of Supervisors comes from Legistar's JSON API or
  Granicus HTML or anywhere else — the result is always the same
  `meeting_meta` + agenda text shape.

  ## Boundary

  Sub-boundary like `GBrain.Harnesses.OpenClaw`: depends on the parent `GBrain`
  context (Repo, etc.) but **not** on `GBrain.Infra`. The two
  external-systems concerns are separate — compute vs. content.

  ## Reading the catalog

      GBrain.Sources.all()                          # → [%{id: "sf-board-of-supervisors", ...}, ...]
      GBrain.Sources.get("sf-board-of-supervisors") # → that source map

  ## Fetching from a source

      {:ok, meetings} = GBrain.Sources.list_meetings(source, since: ~U[2026-01-01 00:00:00Z])
      {:ok, agenda}   = GBrain.Sources.fetch_agenda(source, meetings |> hd() |> Map.get(:id))

  The context functions look up the source's adapter, hand it the
  `adapter_config`, and route the call. Callers never touch adapter
  modules directly.
  """

  use Boundary,
    deps: [GBrain],
    exports: [Adapter, Source]

  alias GBrain.Sources.{Adapter, Catalog, Source}

  # ── Catalog ────────────────────────────────────────────────────────

  @doc "All sources, sorted by jurisdiction + body."
  @spec all() :: [Source.t()]
  defdelegate all(), to: Catalog

  @doc "Fetch a source by id (folder name). Returns nil if not found."
  @spec get(String.t() | atom()) :: Source.t() | nil
  defdelegate get(id), to: Catalog

  @doc "Sources scoped to a region tag, e.g. `:bay_area` / `\"bay-area\"`."
  @spec by_region(String.t() | atom()) :: [Source.t()]
  defdelegate by_region(region), to: Catalog

  # ── Adapter dispatch ───────────────────────────────────────────────

  @doc """
  List meetings for a source. `opts`:

    * `:since` — only meetings on or after this `DateTime`. Default: 90
      days back.
    * `:until` — only meetings on or before this `DateTime`. Default:
      90 days forward.
    * `:limit` — cap result count. Default: 100.
  """
  @spec list_meetings(Source.t(), keyword) ::
          {:ok, [Adapter.meeting_meta()]} | {:error, term}
  def list_meetings(%Source{} = source, opts \\ []) do
    adapter_module(source).list_meetings(source.adapter_config, opts)
  end

  @doc """
  Fetch the agenda text + linked attachments for a meeting.

  `meeting_id` is the adapter-stable id from `meeting_meta.id`.
  """
  @spec fetch_agenda(Source.t(), String.t()) ::
          {:ok, %{text: String.t(), attachments: [map()]}} | {:error, term}
  def fetch_agenda(%Source{} = source, meeting_id) do
    adapter_module(source).fetch_agenda(source.adapter_config, meeting_id)
  end

  @doc "Fetch minutes text for a concluded meeting."
  @spec fetch_minutes(Source.t(), String.t()) ::
          {:ok, %{text: String.t()}} | {:error, term}
  def fetch_minutes(%Source{} = source, meeting_id) do
    adapter_module(source).fetch_minutes(source.adapter_config, meeting_id)
  end

  @adapters %{
    legistar: GBrain.Sources.Adapters.Legistar
  }

  defp adapter_module(%Source{adapter: adapter}) do
    case Map.get(@adapters, adapter) do
      nil -> raise "no adapter registered for #{inspect(adapter)}"
      mod -> mod
    end
  end
end
