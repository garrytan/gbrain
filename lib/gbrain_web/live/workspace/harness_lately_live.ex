defmodule GBrainWeb.Workspace.HarnessLatelyLive do
  @moduledoc """
  The brain's landing surface — "what this brain has been learning lately."

  Reads recent facts (the LLM-extracted statements that are the highest-
  signal output of brain processing) and groups them by day. Headlines
  read the fact body itself; the page it came from sits in the
  attribution beneath.

  Supports `?notability=high|medium|low` and `?kind=event|commitment|...`
  via the one-word label column on each row — clicking "passing" or
  "event" filters the feed to that vocabulary and surfaces a one-line
  prose explanation of what the label means. The deeper definitions
  live at /docs/brain/reading-a-brain.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.{HarnessAccess, LoadError}
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.Workspace.UI

  # Default cap on the feed. 80 covers ~1 month of dense extraction
  # without scrolling forever. When we paginate this surface, this
  # becomes the page size, not the cap.
  @default_limit 80

  @notability_keys ~w(high medium low)
  @kind_keys ~w(fact event commitment belief preference)

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    case HarnessAccess.authorize(socket.assigns[:current_user], harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        {:ok,
         socket
         |> assign(:page_title, "#{harness.name} — Lately")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> assign(:active_notability, nil)
         |> assign(:active_kind, nil)}
    end
  end

  @impl true
  def handle_params(params, _uri, socket) do
    notability = if params["notability"] in @notability_keys, do: params["notability"], else: nil
    kind = if params["kind"] in @kind_keys, do: params["kind"], else: nil

    {:noreply,
     socket
     |> assign(:active_notability, notability)
     |> assign(:active_kind, kind)
     |> load_feed()}
  end

  defp load_feed(socket) do
    opts =
      [limit: @default_limit, order: :newest]
      |> maybe_put(:notability, notability_atom(socket.assigns.active_notability))
      |> maybe_put(:kind, kind_atom(socket.assigns.active_kind))

    case Harnesses.list_facts(socket.assigns.harness, opts) do
      {:ok, facts} ->
        socket
        |> assign(:days, group_by_day(facts))
        |> assign(:total, length(facts))
        |> assign(:load_error, nil)

      {:error, reason} ->
        msg = LoadError.report(reason, socket.assigns.harness, :lately)

        socket
        |> assign(:days, [])
        |> assign(:total, 0)
        |> assign(:load_error, msg)
    end
  end

  defp maybe_put(opts, _key, nil), do: opts
  defp maybe_put(opts, key, value), do: Keyword.put(opts, key, value)

  # Hardcoded string→atom mappings for the URL params we already
  # validated against `@notability_keys` / `@kind_keys`. Using
  # `String.to_existing_atom/1` here was a latent crash: the
  # `:medium`/`:commitment`/`:belief`/`:preference` atoms aren't
  # referenced anywhere else in the app's runtime, so the LV would
  # blow up the first time a user visited a filter URL with one of
  # those values from a cold BEAM.
  defp notability_atom(nil), do: nil
  defp notability_atom("high"), do: :high
  defp notability_atom("medium"), do: :medium
  defp notability_atom("low"), do: :low

  defp kind_atom(nil), do: nil
  defp kind_atom("fact"), do: :fact
  defp kind_atom("event"), do: :event
  defp kind_atom("commitment"), do: :commitment
  defp kind_atom("belief"), do: :belief
  defp kind_atom("preference"), do: :preference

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
      <.sidebar user={@user} harness={@harness} status={@status} section={:lately} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:lately}
        />

        <div class="max-w-4xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <.page_header
            eyebrow={lately_eyebrow(@active_notability, @active_kind)}
            title={lately_title(@active_notability, @active_kind)}
          >
            <:subtitle>
              <%= if filtered?(@active_notability, @active_kind) do %>
                {filter_explanation(@active_notability, @active_kind)}
              <% else %>
                What this brain has been learning. The latest extractions
                up top, oldest at the bottom.
              <% end %>
            </:subtitle>
          </.page_header>

          <%!-- Unfiltered: a single quiet pointer to the docs. Same
                shape used on People + Timeline. --%>
          <p
            :if={!filtered?(@active_notability, @active_kind)}
            class="mt-4 text-xs text-base-content/50"
          >
            <.link
              navigate={~p"/docs/brain/reading-a-brain"}
              class="underline underline-offset-4 decoration-base-content/20 hover:decoration-base-content/55 hover:text-base-content/80"
            >
              How a brain is organized
            </.link>
          </p>

          <%!-- Filter row, only when filtered. Shows "what's on the feed
                right now" plus a quiet Clear link and an even quieter
                deeper-reading link. No icons, no popovers. --%>
          <div
            :if={filtered?(@active_notability, @active_kind)}
            class="mt-6 flex flex-wrap items-baseline gap-x-5 gap-y-2 text-sm text-base-content/65"
          >
            <.link
              navigate={~p"/workspace/harnesses/#{@harness.id}/lately"}
              class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 text-base-content/75 hover:text-base-content"
            >
              ← Back to everything
            </.link>
            <span class="text-base-content/35">·</span>
            <.link
              navigate={~p"/docs/brain/reading-a-brain"}
              class="underline underline-offset-4 decoration-base-content/20 hover:decoration-base-content/60 text-base-content/55 hover:text-base-content/85"
            >
              How a brain is organized
            </.link>
          </div>

          <div
            :if={@load_error}
            role="status"
            class="mt-8 rounded border border-error/25 bg-error/5 px-4 py-3 text-sm text-base-content/85"
          >
            {@load_error}
          </div>

          <%= cond do %>
            <% @load_error -> %>
              <%!-- already rendered --%>
            <% @days == [] -> %>
              <.empty_state active_notability={@active_notability} active_kind={@active_kind} />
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
                      <%!-- Kind word in the left column. Becomes a link
                            to a filter view that explains what the label
                            means. No tooltip, no icon — the word itself
                            is the affordance. --%>
                      <.link
                        patch={kind_filter_path(@harness, fact)}
                        class={[
                          "text-[11px] sm:text-xs tracking-[0.18em] uppercase pt-1 leading-snug",
                          "underline underline-offset-4 decoration-transparent",
                          "hover:decoration-base-content/40",
                          "transition-colors",
                          kind_active?(fact, @active_notability, @active_kind) && "text-base-content",
                          !kind_active?(fact, @active_notability, @active_kind) &&
                            "text-base-content/55 hover:text-base-content"
                        ]}
                      >
                        {kind_word(fact)}
                      </.link>
                      <div class="min-w-0">
                        <p class="text-base leading-relaxed text-base-content/90">
                          {fact["fact"]}
                        </p>
                        <p
                          :if={fact["entity_slug"] || fact["source_session"]}
                          class="mt-2 text-xs text-base-content/55 leading-relaxed"
                        >
                          <.link
                            :if={fact["entity_slug"]}
                            navigate={entity_path(@harness, fact["entity_slug"])}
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

  attr :active_notability, :any, required: true
  attr :active_kind, :any, required: true

  defp empty_state(assigns) do
    ~H"""
    <section class="mt-16 max-w-prose">
      <p class="display text-2xl tracking-tight">
        <%= cond do %>
          <% @active_notability || @active_kind -> %>
            Nothing here yet.
          <% true -> %>
            Nothing yet.
        <% end %>
      </p>
      <p class="mt-3 text-base-content/65 leading-relaxed">
        <%= cond do %>
          <% @active_notability || @active_kind -> %>
            The brain hasn't extracted anything matching this label yet.
            Try going
            <.link
              navigate={"/workspace/harnesses/" <> "#{assigns[:harness] && assigns.harness.id || ""}"}
              class="underline underline-offset-4 decoration-base-content/30"
            >
              back to everything
            </.link>
            and skimming the full feed.
          <% true -> %>
            Once a meeting or document gets written into this brain, the
            statements pulled from it will show up here. Conversational
            sources (meetings, transcripts, notes) produce the most.
            Concept stubs and short pages produce nothing.
        <% end %>
      </p>
    </section>
    """
  end

  # ─── View helpers ────────────────────────────────────────────────

  defp filtered?(nil, nil), do: false
  defp filtered?(_, _), do: true

  defp lately_eyebrow(nil, nil), do: nil

  defp lately_eyebrow(_, _), do: "Lately"

  defp lately_title(nil, nil), do: "Lately"
  defp lately_title("high", _), do: "The central facts"
  defp lately_title("low", _), do: "Passing mentions"
  defp lately_title("medium", _), do: "What's been noted"
  defp lately_title(_, "event"), do: "Events"
  defp lately_title(_, "commitment"), do: "Commitments"
  defp lately_title(_, "belief"), do: "Beliefs"
  defp lately_title(_, "preference"), do: "Preferences"
  defp lately_title(_, "fact"), do: "Standing facts"
  defp lately_title(_, _), do: "Lately"

  # One-line plain-prose explanation, surfaced beneath the title when
  # filtered. Doesn't include the docs link — that lives in the filter
  # row beneath.
  defp filter_explanation("high", _),
    do:
      "Load-bearing claims the brain pulled from its documents. Vote totals, major decisions, structural figures."

  defp filter_explanation("low", _),
    do:
      "Aside-level mentions. Side comments, introductions, procedural notes. Still on record for completeness."

  defp filter_explanation("medium", _),
    do:
      "Things worth recording but not headline material. Most of what the brain learns lands here."

  defp filter_explanation(_, "event"),
    do: "Things that happened on a specific date. Votes, statements, decisions."

  defp filter_explanation(_, "commitment"),
    do: "Promises and obligations someone made on the record."

  defp filter_explanation(_, "belief"), do: "What someone holds to be true."
  defp filter_explanation(_, "preference"), do: "What someone wants to happen."

  defp filter_explanation(_, "fact"),
    do: "Standing claims about the world that aren't bound to a specific moment."

  defp filter_explanation(_, _),
    do: "What this brain has been learning."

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

  # Where clicking the label takes you. Notability words filter by
  # notability; kind words filter by kind. The label is the URL.
  defp kind_filter_path(harness, %{"notability" => "high"}),
    do: ~p"/workspace/harnesses/#{harness.id}/lately?notability=high"

  defp kind_filter_path(harness, %{"notability" => "low"}),
    do: ~p"/workspace/harnesses/#{harness.id}/lately?notability=low"

  defp kind_filter_path(harness, %{"kind" => k})
       when k in ~w(event commitment belief preference) do
    base = ~p"/workspace/harnesses/#{harness.id}/lately"
    base <> "?kind=" <> k
  end

  defp kind_filter_path(harness, _),
    do: ~p"/workspace/harnesses/#{harness.id}/lately?notability=medium"

  # Whether the row's label matches the currently-active filter — so we
  # can darken the link for the active words instead of the muted color.
  defp kind_active?(%{"notability" => "high"}, "high", _), do: true
  defp kind_active?(%{"notability" => "low"}, "low", _), do: true

  defp kind_active?(%{"kind" => k}, _, k) when k in ~w(event commitment belief preference),
    do: true

  defp kind_active?(_, "medium", _), do: false
  defp kind_active?(_, _, _), do: false

  # People get a dedicated profile screen. Non-people entities (orgs,
  # places, concepts) don't yet, so they land on Timeline scoped to
  # the entity — same data, just no profile chrome.
  defp entity_path(harness, "people-" <> _ = slug) do
    "/workspace/harnesses/#{harness.id}/people/#{slug}"
  end

  defp entity_path(harness, slug) when is_binary(slug) do
    "/workspace/harnesses/#{harness.id}/timeline?entity=#{URI.encode(slug)}"
  end

  defp entity_path(harness, _), do: "/workspace/harnesses/#{harness.id}/lately"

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
