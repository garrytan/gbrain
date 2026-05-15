defmodule GBrainWeb.Workspace.HarnessPeopleLive do
  @moduledoc """
  Brain → People. Every distinct `people-*` entity slug referenced by
  at least one fact, rendered as a two-column editorial directory.
  Display-serif name, a lead fact as a blockquote, plain text counts
  beneath. Reads like a publication's contributor index, not a CRM.

  Data: `Harnesses.list_entities/2` with `prefix: "people-"`. The lead
  fact comes embedded in the query result via a LATERAL-style subquery
  (one shellout, not N+1).
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.{HarnessAccess, LoadError}
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    case HarnessAccess.authorize(socket.assigns[:current_user], harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        {:ok,
         socket
         |> assign(:page_title, "#{harness.name} — People")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> load_people()}
    end
  end

  defp load_people(socket) do
    case Harnesses.list_entities(socket.assigns.harness, prefix: "people-", limit: 200) do
      {:ok, rows} ->
        socket
        |> assign(:people, decorate(rows))
        |> assign(:load_error, nil)

      {:error, reason} ->
        msg = LoadError.report(reason, socket.assigns.harness, :people)

        socket
        |> assign(:people, [])
        |> assign(:load_error, msg)
    end
  end

  defp decorate(rows) do
    Enum.map(rows, fn row ->
      slug = row["entity_slug"]
      name = entity_display_name(slug)

      %{
        slug: slug,
        name: name,
        first_letter: first_letter(name),
        fact_count: row["fact_count"] || 0,
        last_seen: row["last_seen"],
        lead_fact: row["lead_fact"]
      }
    end)
  end

  defp first_letter(<<c::utf8, _::binary>>),
    do: <<c::utf8>> |> String.upcase()

  defp first_letter(_), do: "?"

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

        <div class="max-w-5xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <.page_header eyebrow={@harness.name} title={people_title(@people)}>
            <:subtitle>
              Every person mentioned across this brain, with the most
              notable thing on record about them.
            </:subtitle>
          </.page_header>

          <%!-- One quiet pointer to the structure doc. No icon, no
                tooltip, no chip. Just prose underline. --%>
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
            <% @people == [] -> %>
              <.empty_state />
            <% true -> %>
              <section class="mt-14 grid grid-cols-1 md:grid-cols-2 gap-x-12 gap-y-12">
                <article :for={person <- @people} class="break-inside-avoid">
                  <h2 class="display text-2xl tracking-tight leading-tight">
                    <.link
                      navigate={~p"/workspace/harnesses/#{@harness.id}/people/#{person.slug}"}
                      class="hover:underline underline-offset-4 decoration-base-content/40 transition-colors"
                    >
                      {person.name}
                    </.link>
                  </h2>

                  <blockquote
                    :if={person.lead_fact && person.lead_fact["fact"]}
                    class="mt-3 text-sm leading-relaxed text-base-content/85 border-l-2 border-base-content/15 pl-4"
                  >
                    {person.lead_fact["fact"]}
                    <cite
                      :if={person.lead_fact["valid_from"]}
                      class="block mt-2 text-xs text-base-content/55 not-italic"
                    >
                      {fmt_date(person.lead_fact["valid_from"])}
                    </cite>
                  </blockquote>

                  <p class="mt-4 text-xs text-base-content/55 tracking-tight">
                    {person.fact_count} {fact_word(person.fact_count)} on record
                  </p>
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
        No one named yet.
      </p>
      <p class="mt-3 text-base-content/65 leading-relaxed">
        When the brain extracts statements from documents, it names the
        people it finds. Write a meeting transcript or a source document
        through the MCP endpoint and the people in it will show up here.
      </p>
    </section>
    """
  end

  defp fact_word(1), do: "fact"
  defp fact_word(_), do: "facts"

  defp people_title([]), do: "No one yet"
  defp people_title([_]), do: "One person on record"
  defp people_title(people), do: "#{length(people)} people on record"

  defp fmt_date(nil), do: ""

  defp fmt_date(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> Calendar.strftime(dt, "%B %-d, %Y")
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
  defp strip_known_prefix(slug), do: slug

  @particles ~w(of the and a an for in on at by to van der von de la)
  defp capitalize_word(""), do: ""

  defp capitalize_word(word) do
    if word in @particles, do: word, else: String.capitalize(word)
  end
end
