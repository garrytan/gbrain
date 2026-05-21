defmodule GBrainWeb.Workspace.HarnessPersonLive do
  @moduledoc """
  Brain → Person detail. Profile-style view for a single `people-*`
  entity slug. Display-serif name, a per-person count beneath, then a
  chronological feed of every fact on record about them.

  Data: `Harnesses.list_facts/2` with `entity_slug:` set to the person's
  slug. The fact list is capped at 500 — when one person has more than
  that on record we'll paginate, not before.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.{HarnessAccess, LoadError}
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.Workspace.UI

  @default_limit 500

  @impl true
  def mount(%{"harness_id" => harness_id, "slug" => slug}, _session, socket) do
    case HarnessAccess.authorize(socket.assigns[:current_user], harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        # Slug guard: the entity slug really should be in the
        # people- namespace. Anything else, send them back to the
        # entity-scoped Timeline (which works for non-people too).
        if String.starts_with?(slug, "people-") do
          {:ok,
           socket
           |> assign(:page_title, person_title(slug) <> " — " <> harness.name)
           |> assign(:user, socket.assigns[:current_user])
           |> assign(:harness, harness)
           |> assign(:org, org)
           |> assign(:status, Harnesses.derive_status(harness))
           |> assign(:slug, slug)
           |> assign(:name, person_title(slug))
           |> load_person()}
        else
          {:ok,
           push_navigate(socket,
             to: "/workspace/harnesses/#{harness.id}/timeline?entity=#{URI.encode(slug)}"
           )}
        end
    end
  end

  defp load_person(socket) do
    case Harnesses.list_facts(socket.assigns.harness,
           entity_slug: socket.assigns.slug,
           limit: @default_limit,
           order: :newest
         ) do
      {:ok, facts} ->
        socket
        |> assign(:facts, facts)
        |> assign(:fact_count, length(facts))
        |> assign(:load_error, nil)

      {:error, reason} ->
        msg = LoadError.report(reason, socket.assigns.harness, :person)

        socket
        |> assign(:facts, [])
        |> assign(:fact_count, 0)
        |> assign(:load_error, msg)
    end
  end

  # ─── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={:people} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:people}
        />

        <div class="max-w-4xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <%!-- Eyebrow doubles as breadcrumb back to People. --%>
          <.page_header
            eyebrow={"#{@harness.name} · People"}
            eyebrow_navigate={~p"/workspace/harnesses/#{@harness.id}/people"}
            title={@name}
          >
            <:subtitle>
              {@fact_count} {fact_word(@fact_count)} on record across this brain.
            </:subtitle>
          </.page_header>

          <p class="mt-4 text-xs text-base-content/50">
            <.link
              navigate={~p"/docs/brain/reading-a-brain"}
              class="underline underline-offset-4 decoration-base-content/20 hover:decoration-base-content/55 hover:text-base-content/80"
            >
              How a brain is organized
            </.link>
          </p>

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
            <% @facts == [] -> %>
              <.empty_state name={@name} />
            <% true -> %>
              <h2 class="display text-2xl tracking-tight mt-14 mb-6">
                Everything on record
              </h2>
              <ol class="divide-y divide-base-content/5 border-y border-base-content/5">
                <li
                  :for={fact <- @facts}
                  class="py-6 grid grid-cols-[5rem_minmax(0,1fr)] sm:grid-cols-[6.5rem_minmax(0,1fr)] gap-5 sm:gap-8"
                >
                  <time
                    datetime={fact["valid_from"]}
                    class="text-[11px] sm:text-xs tracking-[0.18em] uppercase pt-1 text-base-content/60 leading-snug"
                  >
                    {fmt_date_compact(fact["valid_from"])}
                  </time>
                  <div class="min-w-0">
                    <p
                      :if={notability_eyebrow(fact)}
                      class="text-[11px] uppercase tracking-wider text-base-content/55 mb-1"
                    >
                      {notability_eyebrow(fact)}
                    </p>
                    <p class="text-base leading-relaxed text-base-content/90">
                      {fact["fact"]}
                    </p>
                    <p
                      :if={fact["source_session"]}
                      class="mt-2 text-xs text-base-content/55 leading-relaxed"
                    >
                      <span class="opacity-70">
                        ingest {String.slice(fact["source_session"] || "", 0, 8)}
                      </span>
                    </p>
                  </div>
                </li>
              </ol>

              <%!-- Quiet pivot to the Timeline-scoped-to-this-person
                    view, in case the user wants the chronological
                    layout with the vertical rule + dots. Same data
                    differently presented. --%>
              <p class="mt-10 text-sm text-base-content/55">
                <.link
                  navigate={~p"/workspace/harnesses/#{@harness.id}/timeline?entity=#{@slug}"}
                  class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 text-base-content/75 hover:text-base-content"
                >
                  See {@name} on the timeline
                </.link>
              </p>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  attr :name, :string, required: true

  defp empty_state(assigns) do
    ~H"""
    <section class="mt-16 max-w-prose">
      <p class="display text-2xl tracking-tight">
        Nothing on record for {@name} yet.
      </p>
      <p class="mt-3 text-base-content/65 leading-relaxed">
        This person is referenced in the brain, but no active facts are
        currently attached to them. A previous extraction may have been
        superseded.
      </p>
    </section>
    """
  end

  # ─── View helpers ────────────────────────────────────────────────

  @doc """
  Pluralisation for the fact counter — `"fact"` for 1, `"facts"` for
  everything else. Public so the test suite can pin both branches
  without going through a full render.
  """
  @spec fact_word(integer()) :: String.t()
  def fact_word(1), do: "fact"
  def fact_word(_), do: "facts"

  @doc """
  Tiny eyebrow string above each fact: `"Central · Event"`,
  `"Passing · Commitment"`, etc. Returns `nil` when both notability
  and kind are missing/unknown so the template can skip rendering.
  Public so the per-shape mapping can be tested without a full LV.
  """
  @spec notability_eyebrow(map()) :: String.t() | nil
  def notability_eyebrow(fact) when is_map(fact) do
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

  @doc """
  Format an ISO-8601 timestamp as a short human date like
  `"May 1, 2026"`. `nil` → `""`; unparseable strings pass through
  unchanged so we don't silently swallow upstream data shape errors.
  """
  @spec fmt_date_compact(String.t() | nil) :: String.t()
  def fmt_date_compact(nil), do: ""

  def fmt_date_compact(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> Calendar.strftime(dt, "%b %-d, %Y")
      _ -> iso
    end
  end

  @doc """
  Convert a `people-*` slug into a display title. Particles
  (`van`, `der`, `von`, `de`, `la`) stay lowercase; everything else
  gets `String.capitalize/1`.

      iex> person_title("people-matt-mahan")
      "Matt Mahan"
      iex> person_title("people-frank-m-taylor")
      "Frank M Taylor"

  Non-people slugs pass through unchanged.
  """
  @spec person_title(String.t()) :: String.t()
  def person_title("people-" <> rest) do
    rest
    |> String.split("-")
    |> Enum.map_join(" ", &capitalize_word/1)
  end

  def person_title(slug), do: slug

  @particles ~w(van der von de la)
  defp capitalize_word(""), do: ""

  defp capitalize_word(word) do
    if word in @particles, do: word, else: String.capitalize(word)
  end
end
