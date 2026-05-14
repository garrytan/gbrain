defmodule GBrainWeb.Workspace.MemoryLatelyLive do
  @moduledoc """
  The brain's landing surface — "what this brain has been learning lately."

  Reads recent facts (the LLM-extracted statements that are the highest-
  signal output of brain processing) and groups them by day. Headlines
  read the fact body itself; the page it came from sits in the
  attribution beneath. Inverts the page-first card grids: a brain isn't
  a list of files, it's a record of what those files said.
  """

  use GBrainWeb, :live_view

  alias GBrain.Memories
  alias GBrainWeb.Workspace.MemoryAccess
  import GBrainWeb.Workspace.MemorySidebar.Components
  import GBrainWeb.Workspace.UI

  # Default cap on the feed. 80 covers ~1 month of dense extraction
  # without scrolling forever. When we paginate this surface, this
  # becomes the page size, not the cap.
  @default_limit 80

  @impl true
  def mount(%{"memory_id" => memory_id}, _session, socket) do
    case MemoryAccess.authorize(socket.assigns[:current_user], memory_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, memory, org} ->
        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Lately")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:status, Memories.derive_status(memory))
         |> load_feed()}
    end
  end

  defp load_feed(socket) do
    case Memories.list_facts(socket.assigns.memory, limit: @default_limit, order: :newest) do
      {:ok, facts} ->
        socket
        |> assign(:days, group_by_day(facts))
        |> assign(:total, length(facts))
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:days, [])
        |> assign(:total, 0)
        |> assign(:load_error, inspect(reason))
    end
  end

  # Group facts by calendar day in the local-ish UTC bucket. Within a
  # day, preserve the source ordering (already valid_from desc from
  # the query). Returns a list of %{label, date, facts} ordered newest
  # day first.
  defp group_by_day(facts) do
    facts
    |> Enum.group_by(&day_key/1)
    |> Enum.map(fn {date, facts} -> %{date: date, label: day_label(date), facts: facts} end)
    |> Enum.sort_by(& &1.date, {:desc, Date})
  end

  defp day_key(fact) do
    case fact["valid_from"] do
      iso when is_binary(iso) ->
        case DateTime.from_iso8601(iso) do
          {:ok, dt, _} -> DateTime.to_date(dt)
          _ -> ~D[1970-01-01]
        end

      _ ->
        ~D[1970-01-01]
    end
  end

  defp day_label(%Date{} = d) do
    today = Date.utc_today()
    diff = Date.diff(today, d)

    cond do
      diff == 0 -> "Today"
      diff == 1 -> "Yesterday"
      diff < 7 -> Calendar.strftime(d, "%A")
      d.year == today.year -> Calendar.strftime(d, "%B %-d")
      true -> Calendar.strftime(d, "%B %-d, %Y")
    end
  end

  # ─── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} memory={@memory} status={@status} section={:lately} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          memory={@memory}
          status={@status}
          section={:lately}
        />

        <div class="max-w-3xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <.page_header eyebrow={@memory.name} title="Lately">
            <:subtitle>
              What this brain has been learning. The latest extractions
              up top, oldest at the bottom. Click any source to read the
              record it came from.
            </:subtitle>
          </.page_header>

          <div
            :if={@load_error}
            role="status"
            class="mt-8 rounded border border-error/25 bg-error/5 px-4 py-3 text-sm text-base-content/85"
          >
            Could not load the feed: {@load_error}
          </div>

          <%= cond do %>
            <% @load_error -> %>
              <%!-- already rendered --%>
            <% @days == [] -> %>
              <.empty_state />
            <% true -> %>
              <section class="mt-14 space-y-14">
                <article :for={day <- @days}>
                  <h2 class="text-xs tracking-[0.22em] uppercase text-base-content/55 mb-5">
                    {day.label}
                  </h2>
                  <ul class="space-y-7">
                    <li
                      :for={fact <- day.facts}
                      class="grid grid-cols-[4.5rem_minmax(0,1fr)] sm:grid-cols-[6rem_minmax(0,1fr)] gap-5 sm:gap-8"
                    >
                      <%!-- Word in place of icon: "noted" / "central"
                            / "passing". One word, lowercase, the same
                            tracking as eyebrows elsewhere. --%>
                      <span class="text-[11px] sm:text-xs tracking-[0.18em] uppercase pt-1 text-base-content/55 leading-snug">
                        {kind_word(fact)}
                      </span>
                      <div class="min-w-0">
                        <p class="text-base leading-relaxed text-base-content/90">
                          {fact["fact"]}
                        </p>
                        <p class="mt-2 text-xs text-base-content/55 leading-relaxed">
                          <.link
                            :if={fact["entity_slug"]}
                            navigate={person_or_entity_path(@memory, fact["entity_slug"])}
                            class="mr-3 underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 text-base-content/75 hover:text-base-content"
                          >
                            {entity_display_name(fact["entity_slug"])}
                          </.link>
                          <span :if={fact["source_session"]} class="opacity-70">
                            ingest {String.slice(fact["source_session"] || "", 0, 8)}
                          </span>
                        </p>
                      </div>
                    </li>
                  </ul>
                </article>
              </section>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  defp empty_state(assigns) do
    ~H"""
    <section class="mt-16 max-w-prose">
      <p class="display text-2xl tracking-tight">
        Nothing yet.
      </p>
      <p class="mt-3 text-base-content/65 leading-relaxed">
        Once a meeting or document gets written into this brain, the
        statements pulled from it will show up here. Conversational
        sources (meetings, transcripts, notes) produce the most.
        Concept stubs and short pages produce nothing.
      </p>
    </section>
    """
  end

  # ─── View helpers ────────────────────────────────────────────────

  # Lowercase one-word category for the left column. We use the fact's
  # notability when it carries signal, and fall back to the kind. The
  # goal is "the eye sees a word, not a glyph."
  defp kind_word(%{"notability" => "high"}), do: "central"
  defp kind_word(%{"notability" => "low"}), do: "passing"
  defp kind_word(%{"kind" => "event"}), do: "event"
  defp kind_word(%{"kind" => "commitment"}), do: "commitment"
  defp kind_word(%{"kind" => "belief"}), do: "belief"
  defp kind_word(%{"kind" => "preference"}), do: "preference"
  defp kind_word(_), do: "noted"

  # Entity click-throughs all land on Timeline with the entity filter
  # applied, since person-detail and entity-detail screens are a later
  # iteration. Timeline-with-entity is a real "everything about X" view
  # and works for people, orgs, places identically.
  defp person_or_entity_path(memory, slug) when is_binary(slug) do
    "/workspace/brains/#{memory.id}/timeline?entity=#{URI.encode(slug)}"
  end

  defp person_or_entity_path(memory, _), do: "/workspace/brains/#{memory.id}"

  # `people-matt-mahan` → `Matt Mahan`
  # `city-of-san-jose`  → `City of San Jose`
  # `organizations-san-jose-city-council` → `San Jose City Council`
  defp entity_display_name(slug) when is_binary(slug) do
    slug
    |> strip_known_prefix()
    |> String.split("-")
    |> Enum.map_join(" ", &capitalize_word/1)
  end

  defp entity_display_name(_), do: ""

  defp strip_known_prefix("people-" <> rest), do: rest
  defp strip_known_prefix("organizations-" <> rest), do: rest
  defp strip_known_prefix("city-of-" <> rest), do: "City of " <> rest
  defp strip_known_prefix(slug), do: slug

  @particles ~w(of the and a an for in on at by to)
  defp capitalize_word(""), do: ""

  defp capitalize_word(word) do
    if word in @particles, do: word, else: String.capitalize(word)
  end
end
