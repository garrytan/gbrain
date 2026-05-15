defmodule GBrainWeb.Workspace.HarnessTimelineLive do
  @moduledoc """
  Brain → Timeline. Chronological feed of every fact in the brain,
  hung off a single vertical rule with a dot per entry. When `?entity=`
  is present, scopes to "everything we know about this entity" — the
  closest thing to a person-detail screen until that lands as its own
  surface in the next iteration.

  Data: `Harnesses.list_facts/2` ordered by `valid_from desc`, capped
  at 500. Year-jumper aside on lg+ widths.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.{HarnessAccess, LoadError}
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.Workspace.UI

  @default_limit 500

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    case HarnessAccess.authorize(socket.assigns[:current_user], harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        {:ok,
         socket
         |> assign(:page_title, "#{harness.name} — Timeline")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> assign(:active_entity, nil)}
    end
  end

  @impl true
  def handle_params(params, _uri, socket) do
    entity = params["entity"]

    {:noreply,
     socket
     |> assign(:active_entity, entity)
     |> load_timeline()}
  end

  defp load_timeline(socket) do
    opts =
      [limit: @default_limit, order: :newest]
      |> maybe_put_entity(socket.assigns.active_entity)

    case Harnesses.list_facts(socket.assigns.harness, opts) do
      {:ok, facts} ->
        socket
        |> assign(:years, group_by_year(facts))
        |> assign(:total, length(facts))
        |> assign(:load_error, nil)

      {:error, reason} ->
        msg = LoadError.report(reason, socket.assigns.harness, :timeline)

        socket
        |> assign(:years, [])
        |> assign(:total, 0)
        |> assign(:load_error, msg)
    end
  end

  defp maybe_put_entity(opts, nil), do: opts
  defp maybe_put_entity(opts, ""), do: opts
  defp maybe_put_entity(opts, slug), do: Keyword.put(opts, :entity_slug, slug)

  # Group by year, descending. Within a year, preserve source ordering
  # (already valid_from desc). Returns
  # [%{year: 2025, entries: [...]}].
  defp group_by_year(facts) do
    facts
    |> Enum.group_by(&year_of/1)
    |> Enum.map(fn {year, entries} -> %{year: year, entries: entries} end)
    |> Enum.sort_by(& &1.year, :desc)
  end

  defp year_of(fact) do
    case fact["valid_from"] do
      iso when is_binary(iso) ->
        case DateTime.from_iso8601(iso) do
          {:ok, dt, _} -> dt.year
          _ -> nil
        end

      _ ->
        nil
    end
  end

  # ─── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={:timeline} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:timeline}
        />

        <div class="max-w-5xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <.page_header
            eyebrow={timeline_eyebrow(@harness, @active_entity)}
            title={timeline_title(@active_entity)}
          >
            <:subtitle>
              <%= cond do %>
                <% @active_entity -> %>
                  Everything on record about this entity, newest first.
                <% true -> %>
                  Every statement extracted from this brain, hung on the
                  year it belongs to.
              <% end %>
            </:subtitle>
          </.page_header>

          <%!-- One quiet pointer to the structure doc. Same shape on
                People + Lately so users learn the affordance once. --%>
          <p :if={!@active_entity} class="mt-4 text-xs text-base-content/50">
            <.link
              navigate={~p"/docs/brain/reading-a-brain"}
              class="underline underline-offset-4 decoration-base-content/20 hover:decoration-base-content/55 hover:text-base-content/80"
            >
              How a brain is organized
            </.link>
          </p>

          <%!-- Active entity chip with a "clear" affordance, when filtered. --%>
          <div
            :if={@active_entity}
            class="mt-8 flex items-baseline gap-3 text-sm text-base-content/65"
          >
            <span class="text-xs tracking-[0.18em] uppercase text-base-content/55">
              Showing
            </span>
            <span class="font-medium text-base-content/90">
              {entity_display_name(@active_entity)}
            </span>
            <.link
              navigate={~p"/workspace/harnesses/#{@harness.id}/timeline"}
              class="ml-2 underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 text-base-content/70 hover:text-base-content"
            >
              Clear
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
            <% @years == [] -> %>
              <.empty_state active_entity={@active_entity} />
            <% true -> %>
              <div class="mt-14 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_6rem] gap-x-12">
                <div class="min-w-0">
                  <%!-- One DaisyUI vertical timeline per year. The
                        per-year split keeps the year heading flowing
                        with the same column rhythm as Lately's day
                        groups, and the connector breaks visibly
                        between years.
                        timeline-snap-icon: anchor the dot to the top
                        of the row (next to the date eyebrow), not the
                        middle of the body.
                        timeline-compact: collapse to single-sided so
                        all content lives in timeline-end.
                        --%>
                  <section
                    :for={year_block <- @years}
                    id={"year-#{year_block.year}"}
                    class="mb-14"
                  >
                    <h2 class="display text-3xl tracking-tight mb-3">
                      {year_block.year}
                    </h2>
                    <ul class="timeline timeline-vertical timeline-snap-icon timeline-compact">
                      <li :for={fact <- year_block.entries}>
                        <hr class="bg-base-content/15" />
                        <div class="timeline-middle">
                          <span
                            class="block w-2 h-2 rounded-full bg-base-content/45"
                            aria-hidden="true"
                          >
                          </span>
                        </div>
                        <div class="timeline-end pb-6 pl-3 sm:pl-4">
                          <p class="text-xs tracking-[0.18em] uppercase text-base-content/55 leading-snug">
                            {fmt_date_compact(fact["valid_from"])}
                          </p>
                          <p class="mt-1 text-base leading-relaxed text-base-content/90">
                            {fact["fact"]}
                          </p>
                          <p
                            :if={
                              fact["entity_slug"] &&
                                fact["entity_slug"] != @active_entity
                            }
                            class="mt-1.5 text-xs text-base-content/55"
                          >
                            <%!-- People go to the profile screen.
                                  Other entities (orgs, places, concepts)
                                  narrow Timeline since they have no
                                  profile destination yet. --%>
                            <.link
                              navigate={entity_link(@harness, fact["entity_slug"])}
                              class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 text-base-content/75 hover:text-base-content"
                            >
                              {entity_display_name(fact["entity_slug"])}
                            </.link>
                          </p>
                        </div>
                        <hr class="bg-base-content/15" />
                      </li>
                    </ul>
                  </section>
                </div>

                <%!-- Year-jumper sticky aside. Only renders when there's
                      more than one year on screen. --%>
                <nav
                  :if={length(@years) > 1}
                  aria-label="Jump to year"
                  class="hidden lg:block sticky top-12 self-start"
                >
                  <ul class="space-y-2 text-xs tracking-[0.15em] uppercase">
                    <li :for={y <- @years}>
                      <.link
                        href={"#year-#{y.year}"}
                        class="text-base-content/55 hover:text-base-content"
                      >
                        {y.year}
                      </.link>
                    </li>
                  </ul>
                </nav>
              </div>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  attr :active_entity, :any, required: true

  defp empty_state(assigns) do
    ~H"""
    <section class="mt-16 max-w-prose">
      <p class="display text-2xl tracking-tight">
        <%= cond do %>
          <% @active_entity -> %>
            Nothing on file for {entity_display_name(@active_entity)} yet.
          <% true -> %>
            Nothing on the timeline yet.
        <% end %>
      </p>
      <p class="mt-3 text-base-content/65 leading-relaxed">
        Once statements with dates get extracted from records in this
        brain, they show up here as a chronological stream.
      </p>
    </section>
    """
  end

  # ─── View helpers ────────────────────────────────────────────────

  defp entity_link(harness, "people-" <> _ = slug),
    do: "/workspace/harnesses/#{harness.id}/people/#{slug}"

  defp entity_link(harness, slug) when is_binary(slug),
    do: "/workspace/harnesses/#{harness.id}/timeline?entity=#{URI.encode(slug)}"

  defp entity_link(harness, _), do: "/workspace/harnesses/#{harness.id}/timeline"

  defp timeline_eyebrow(harness, nil), do: harness.name
  defp timeline_eyebrow(harness, _entity), do: "#{harness.name} · Timeline"

  defp timeline_title(nil), do: "On record"
  defp timeline_title(slug), do: entity_display_name(slug)

  defp fmt_date_compact(nil), do: ""

  defp fmt_date_compact(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> Calendar.strftime(dt, "%b %-d, %Y")
      _ -> iso
    end
  end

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

  @particles ~w(of the and a an for in on at by to van der von de la)
  defp capitalize_word(""), do: ""

  defp capitalize_word(word) do
    if word in @particles, do: word, else: String.capitalize(word)
  end
end
