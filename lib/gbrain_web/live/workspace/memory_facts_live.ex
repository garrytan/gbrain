defmodule GBrainWeb.Workspace.MemoryFactsLive do
  @moduledoc """
  Brain → Facts. Reads `facts` rows direct from the brain's Postgres
  (via `Memories.list_facts/2`, bypassing MCP `recall`'s visibility=world
  filter) and renders them editorially: date-column on the left, fact
  body to the right, notability + kind as words rather than chips.

  First-pass: notability filter + entity filter via querystring, no
  pagination yet. The list caps at 200 server-side which covers the
  brain-2 staging fixture (35 facts) with plenty of headroom.
  """

  use GBrainWeb, :live_view

  alias GBrain.Memories
  alias GBrainWeb.Workspace.MemoryAccess
  import GBrainWeb.Workspace.MemorySidebar.Components
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"memory_id" => memory_id}, _session, socket) do
    case MemoryAccess.authorize(socket.assigns[:current_user], memory_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, memory, org} ->
        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Facts")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:status, Memories.derive_status(memory))
         |> assign(:active_notability, :all)
         |> assign(:active_entity, nil)
         |> assign(:facts, [])
         |> assign(:counts, %{all: 0, high: 0, medium: 0, low: 0})
         |> assign(:load_error, nil)
         |> load_facts()}
    end
  end

  @impl true
  def handle_params(params, _uri, socket) do
    notability =
      case params["notability"] do
        "high" -> :high
        "medium" -> :medium
        "low" -> :low
        _ -> :all
      end

    entity = params["entity"]

    {:noreply,
     socket
     |> assign(:active_notability, notability)
     |> assign(:active_entity, entity)
     |> load_facts()}
  end

  defp load_facts(socket) do
    memory = socket.assigns.memory

    facts_opts =
      []
      |> maybe_put(:notability, socket.assigns.active_notability, :all)
      |> maybe_put(:entity_slug, socket.assigns.active_entity, nil)
      |> Keyword.put(:order, :newest)

    case Memories.list_facts(memory, facts_opts) do
      {:ok, facts} ->
        socket
        |> assign(:facts, facts)
        |> assign(:counts, count_by_notability(facts))
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:facts, [])
        |> assign(:counts, %{all: 0, high: 0, medium: 0, low: 0})
        |> assign(:load_error, format_reason(reason))
    end
  end

  defp maybe_put(opts, _key, value, sentinel) when value == sentinel, do: opts
  defp maybe_put(opts, key, value, _sentinel), do: Keyword.put(opts, key, value)

  # Counts are derived from the loaded set when no notability filter is
  # active, so the facet strip shows totals. When a notability filter
  # IS active the loaded set is already filtered, so we can't derive
  # other-facet counts from it. Show them as nil and the template
  # rounds that to a blank.
  defp count_by_notability(facts) do
    Enum.reduce(facts, %{all: 0, high: 0, medium: 0, low: 0}, fn fact, acc ->
      kind =
        case fact["notability"] do
          "high" -> :high
          "medium" -> :medium
          "low" -> :low
          _ -> :medium
        end

      acc
      |> Map.update!(:all, &(&1 + 1))
      |> Map.update!(kind, &(&1 + 1))
    end)
  end

  defp format_reason(reason) when is_binary(reason), do: reason
  defp format_reason(reason), do: inspect(reason)

  # ─── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} memory={@memory} status={@status} section={:facts} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          memory={@memory}
          status={@status}
          section={:facts}
        />

        <div class="max-w-3xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <.page_header
            eyebrow={"#{@memory.name} · Facts"}
            title={facts_title(@counts.all, @active_notability, @active_entity)}
          >
            <:subtitle>
              <%= cond do %>
                <% @active_entity -> %>
                  What this brain knows about <span class="font-medium text-base-content">
                    {entity_display_name(@active_entity)}
                  </span>.
                <% true -> %>
                  Statements extracted from the documents in this brain.
                  Newest first.
              <% end %>
            </:subtitle>
          </.page_header>

          <%!-- Notability facet strip. Each cell links to a filtered
                view; the active one carries the bottom border. --%>
          <nav
            aria-label="Filter facts by notability"
            class="mt-10 flex flex-wrap gap-x-6 gap-y-2 text-sm border-b border-base-content/10 pb-3"
          >
            <.facet_link
              href={facts_path(@memory, nil, @active_entity)}
              active?={@active_notability == :all}
            >
              All <span class="opacity-50 ml-1">{@counts.all}</span>
            </.facet_link>
            <.facet_link
              href={facts_path(@memory, :high, @active_entity)}
              active?={@active_notability == :high}
            >
              Central
              <span class="opacity-50 ml-1">
                {notability_facet_count(:high, @active_notability, @counts)}
              </span>
            </.facet_link>
            <.facet_link
              href={facts_path(@memory, :medium, @active_entity)}
              active?={@active_notability == :medium}
            >
              Noted
              <span class="opacity-50 ml-1">
                {notability_facet_count(:medium, @active_notability, @counts)}
              </span>
            </.facet_link>
            <.facet_link
              href={facts_path(@memory, :low, @active_entity)}
              active?={@active_notability == :low}
            >
              Passing
              <span class="opacity-50 ml-1">
                {notability_facet_count(:low, @active_notability, @counts)}
              </span>
            </.facet_link>

            <span
              :if={@active_entity}
              class="ml-auto flex items-baseline gap-3 text-sm text-base-content/55"
            >
              <span>Filtered to {entity_display_name(@active_entity)}</span>
              <.link
                navigate={facts_path(@memory, @active_notability, nil)}
                class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 text-base-content/70 hover:text-base-content"
              >
                Clear
              </.link>
            </span>
          </nav>

          <%!-- Load error: surfaces direct-Postgres failures (brain
                unreachable, psql missing, etc.) instead of silently
                showing zero facts. --%>
          <div
            :if={@load_error}
            role="status"
            class="mt-8 rounded border border-error/25 bg-error/5 px-4 py-3 text-sm text-base-content/85"
          >
            Could not load facts: {@load_error}
          </div>

          <%!-- Empty state — by far the most common in dev. Editorial
                copy, not a placeholder graphic. --%>
          <%= cond do %>
            <% @load_error -> %>
              <%!-- error already rendered above --%>
            <% @facts == [] -> %>
              <.empty_state active_notability={@active_notability} active_entity={@active_entity} />
            <% true -> %>
              <ol class="mt-10 divide-y divide-base-content/5 border-y border-base-content/5">
                <li :for={fact <- @facts} class="py-7">
                  <.fact_entry fact={fact} memory={@memory} active_entity={@active_entity} />
                </li>
              </ol>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  # ─── Components (page-private) ───────────────────────────────────

  attr :href, :string, required: true
  attr :active?, :boolean, required: true
  slot :inner_block, required: true

  defp facet_link(assigns) do
    ~H"""
    <.link
      patch={@href}
      class={[
        "pb-2 -mb-px border-b transition-colors",
        if(@active?,
          do: "border-base-content text-base-content",
          else: "border-transparent text-base-content/55 hover:text-base-content"
        )
      ]}
    >
      {render_slot(@inner_block)}
    </.link>
    """
  end

  attr :fact, :map, required: true
  attr :memory, :map, required: true
  attr :active_entity, :any, required: true

  defp fact_entry(assigns) do
    ~H"""
    <article class="grid grid-cols-[6rem_minmax(0,1fr)] gap-6 sm:gap-8">
      <%!-- Left column: date, fixed-width, baseline-aligned with the
            first line of the fact body. Tracking + size matches the
            small-caps eyebrow rhythm used elsewhere in /workspace. --%>
      <time
        datetime={@fact["valid_from"]}
        class="text-xs tracking-[0.18em] uppercase pt-1 text-base-content/60 leading-snug"
      >
        {fmt_date_compact(@fact["valid_from"])}
      </time>

      <div class="min-w-0">
        <%!-- Eyebrow line above the fact: notability word + kind, only
              rendered when they carry signal. Medium notability + a
              plain "fact" kind = no eyebrow, the body speaks for itself.
              --%>
        <p
          :if={notability_eyebrow(@fact)}
          class="text-xs uppercase tracking-wider text-base-content/55 mb-1.5"
        >
          {notability_eyebrow(@fact)}
        </p>

        <%!-- Fact body — real prose. text-base, generous leading. --%>
        <p class="text-base leading-relaxed text-base-content/90">
          {@fact["fact"]}
        </p>

        <%!-- Provenance + entity links, plain text. --%>
        <p class="mt-3 text-xs text-base-content/55 leading-relaxed">
          <.link
            :if={
              @fact["entity_slug"] &&
                @fact["entity_slug"] != @active_entity
            }
            patch={facts_path(@memory, :all, @fact["entity_slug"])}
            class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 text-base-content/75 hover:text-base-content mr-3"
          >
            {entity_display_name(@fact["entity_slug"])}
          </.link>

          <span :if={@fact["source"]} class="mr-3">
            {source_word(@fact["source"])}
          </span>

          <%!-- TODO: source_markdown_slug is null on every brain-2 fact
                today (sources.local_path unset on the brain runtime).
                When that's wired, this becomes "from {source_title}"
                with a real link. Until then we surface the put_page
                session id, which at least disambiguates which ingest
                batch a fact came from. --%>
          <span
            :if={@fact["source_session"] && !@fact["source_markdown_slug"]}
            class="opacity-70"
          >
            session {String.slice(@fact["source_session"] || "", 0, 8)}
          </span>
        </p>
      </div>
    </article>
    """
  end

  attr :active_notability, :atom, required: true
  attr :active_entity, :any, required: true

  defp empty_state(assigns) do
    ~H"""
    <section class="mt-16 max-w-prose">
      <p class="display text-2xl tracking-tight">
        <%= cond do %>
          <% @active_entity -> %>
            Nothing on file for {entity_display_name(@active_entity)} yet.
          <% @active_notability == :all -> %>
            No facts yet.
          <% true -> %>
            Nothing at this notability yet.
        <% end %>
      </p>
      <p class="mt-3 text-base-content/65 leading-relaxed">
        Facts get extracted from page bodies when you write a page through
        the MCP endpoint. Conversational pages (meetings, notes, sources)
        with substantive prose are eligible; short stubs and concept
        pages are not.
      </p>
    </section>
    """
  end

  # ─── View helpers ────────────────────────────────────────────────

  defp facts_title(_count, _notability, entity) when is_binary(entity) do
    entity_display_name(entity)
  end

  defp facts_title(count, :all, _entity), do: "#{count} facts"
  defp facts_title(count, :high, _entity), do: "#{count} central facts"
  defp facts_title(count, :medium, _entity), do: "#{count} noted facts"
  defp facts_title(count, :low, _entity), do: "#{count} passing facts"

  defp facts_path(memory, notability, entity) do
    params =
      []
      |> maybe_qs("notability", notability_param(notability))
      |> maybe_qs("entity", entity)

    base = "/workspace/brains/#{memory.id}/facts"

    case params do
      [] -> base
      params -> base <> "?" <> URI.encode_query(params)
    end
  end

  defp maybe_qs(params, _key, nil), do: params
  defp maybe_qs(params, _key, ""), do: params
  defp maybe_qs(params, key, value), do: [{key, value} | params]

  defp notability_param(:high), do: "high"
  defp notability_param(:medium), do: "medium"
  defp notability_param(:low), do: "low"
  defp notability_param(_), do: nil

  # When a notability filter is active, the loaded set doesn't contain
  # the other facets' rows, so we don't have an honest count. Show a
  # placeholder rather than misleading zeros.
  defp notability_facet_count(facet, :all, counts), do: Map.get(counts, facet, 0)
  defp notability_facet_count(facet, facet, counts), do: Map.get(counts, facet, 0)
  defp notability_facet_count(_facet, _active, _counts), do: "·"

  # Eyebrow above the fact body. Builds a phrase from notability +
  # kind, omitting parts that carry no signal at medium / "fact".
  defp notability_eyebrow(fact) do
    parts =
      [
        notability_word(fact["notability"]),
        kind_word(fact["kind"])
      ]
      |> Enum.reject(&(&1 in [nil, ""]))

    case parts do
      [] -> nil
      ps -> Enum.join(ps, " · ")
    end
  end

  defp notability_word("high"), do: "Central"
  defp notability_word("low"), do: "Passing"
  defp notability_word(_), do: nil

  defp kind_word("event"), do: "Event"
  defp kind_word("commitment"), do: "Commitment"
  defp kind_word("belief"), do: "Belief"
  defp kind_word("preference"), do: "Preference"
  defp kind_word(_), do: nil

  defp source_word("mcp:put_page"), do: "via put_page"
  defp source_word("sync:import"), do: "via sync"
  defp source_word("mcp:extract_facts"), do: "via extract_facts"
  defp source_word("file_upload"), do: "via file upload"
  defp source_word("code_import"), do: "via code import"
  defp source_word(other) when is_binary(other), do: "via #{other}"
  defp source_word(_), do: nil

  # `people-matt-mahan` → `Matt Mahan`
  # `city-of-san-jose` → `City of San Jose`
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

  # Lowercase short particles that read as titles, capitalize everything
  # else. Keeps "City of San Jose" reading right, not "City Of San Jose".
  @particles ~w(of the and a an for in on at by to)
  defp capitalize_word(""), do: ""

  defp capitalize_word(word) do
    if word in @particles, do: word, else: String.capitalize(word)
  end

  defp fmt_date_compact(nil), do: ""

  defp fmt_date_compact(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> Calendar.strftime(dt, "%b %d %Y")
      _ -> iso
    end
  end
end
