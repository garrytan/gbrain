defmodule GBrainWeb.Workspace.BrainNotesLive do
  @moduledoc """
  Markdown pages the in-container agent has written to the brain's
  volume under `/data/brain/`. Read-only viewer over gbrain's
  canonical brain tree — people, companies, meetings, concepts,
  civic, sources, media — whatever the agent has filed via brain-ops.

  Layout: a category sidebar (top-level dirs), a file list for the
  selected category (sub-grouped for nested dirs like
  `meetings/<slug>/<file>`), a rendered-markdown pane on the right.

  Both the selected category and selected file are query-param
  navigation so URLs are shareable across the org.
  """

  use GBrainWeb, :live_view

  alias GBrain.Brains
  alias GBrainWeb.Workspace.BrainAccess
  import GBrainWeb.Workspace.BrainSidebar.Components

  # Top-level directories from gbrain's brain-ops contract, in the
  # order we want them rendered. Anything outside this list lands in
  # "other" — a single bucket for top-level files like briefing.md or
  # any custom directory the agent invents.
  @known_categories ~w(people companies meetings civic concepts sources media deals)

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    user = socket.assigns[:current_user]

    case BrainAccess.authorize(user, brain_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, brain, org} ->
        brain = Brains.with_runtime(brain)

        {:ok,
         socket
         |> assign(:page_title, "#{brain.name} — Notes")
         |> assign(:user, user)
         |> assign(:brain, brain)
         |> assign(:org, org)
         |> assign(:status, Brains.derive_status(brain))
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> assign(:filter, "")
         |> assign(:active_category, nil)
         |> load_notes()}
    end
  end

  @impl true
  def handle_params(params, _uri, socket) do
    socket =
      socket
      |> assign(:active_category, params["category"] || default_category(socket))
      |> assign(:filter, params["q"] || "")

    case params["path"] do
      path when is_binary(path) and path != "" ->
        {:noreply, load_note(socket, path)}

      _ ->
        {:noreply, assign(socket, selected: nil, rendered: nil)}
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_notes(socket)}
  end

  @impl true
  def handle_event("filter", %{"q" => q}, socket) do
    # Client-side feel: filter is just a re-render. Keep the URL in
    # sync so a shared link includes the active filter.
    %{brain: brain, active_category: cat} = socket.assigns

    {:noreply,
     socket
     |> assign(:filter, q)
     |> push_patch(
       to: ~p"/workspace/brains/#{brain.id}/notes?#{filter_params(cat, q, nil)}",
       replace: true
     )}
  end

  defp load_notes(socket) do
    case Brains.list_notes(socket.assigns.brain) do
      {:ok, notes} ->
        categories = build_categories(notes)

        socket
        |> assign(:notes, notes)
        |> assign(:categories, categories)
        |> assign(:active_category, socket.assigns.active_category || pick_default(categories))
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:notes, [])
        |> assign(:categories, [])
        |> assign(:load_error, reason)
    end
  end

  defp load_note(socket, path) do
    case Brains.read_note(socket.assigns.brain, path) do
      {:ok, body} ->
        rendered = render_markdown(body)
        assign(socket, selected: %{path: path, body: body}, rendered: rendered)

      {:error, _reason} ->
        socket
        |> put_flash(:error, "Couldn't read that note.")
        |> assign(selected: nil, rendered: nil)
    end
  end

  # Earmark with `compact_output` and `escape: true` (the default) is
  # safe enough for in-container content the agent wrote — but the
  # recipe is the trust boundary, not the renderer. Treat this like any
  # rendered-markdown context: don't loosen `escape:` without a reason.
  defp render_markdown(body) do
    case Earmark.as_html(body, compact_output: true) do
      {:ok, html, _} -> Phoenix.HTML.raw(html)
      {:error, html, _} -> Phoenix.HTML.raw(html)
    end
  end

  # Build `[{category_id, %{label, count, notes}}, ...]` ordered
  # known-categories-first then any unknown directories the agent
  # invented, then "other" (top-level files) last. Empty categories
  # are omitted — no "People (0)" row on a fresh brain.
  @doc false
  # Public for unit testing — pure function, no side effects.
  def build_categories(notes) do
    by_cat = Enum.group_by(notes, &category_for/1)

    known =
      @known_categories
      |> Enum.flat_map(fn id ->
        case Map.get(by_cat, id) do
          nil -> []
          ns -> [{id, %{label: pretty_label(id), count: length(ns), notes: ns}}]
        end
      end)

    unknown =
      by_cat
      |> Map.keys()
      |> Enum.reject(&(&1 in @known_categories or &1 == "_other"))
      |> Enum.sort()
      |> Enum.map(fn id ->
        ns = Map.fetch!(by_cat, id)
        {id, %{label: pretty_label(id), count: length(ns), notes: ns}}
      end)

    other =
      case Map.get(by_cat, "_other") do
        nil -> []
        ns -> [{"_other", %{label: "Other", count: length(ns), notes: ns}}]
      end

    known ++ unknown ++ other
  end

  # First path segment is the category. Notes shaped `<category>/...`
  # group under `<category>`. Top-level files (no slash) land in
  # "_other".
  defp category_for(%{path: path}) do
    case String.split(path, "/", parts: 2) do
      [_no_slash] -> "_other"
      [category, _rest] -> category
    end
  end

  defp pretty_label("_other"), do: "Other"

  defp pretty_label(id) do
    id |> String.replace("-", " ") |> String.capitalize()
  end

  # Default category to show on first load: first non-empty known
  # category, or first unknown, or "_other".
  defp pick_default([]), do: nil
  defp pick_default([{id, _} | _]), do: id

  defp default_category(socket) do
    case socket.assigns[:categories] do
      [{id, _} | _] -> id
      _ -> nil
    end
  end

  # Within a selected category, sub-group files by their next path
  # segment when applicable. `meetings/<slug>/<file>.md` groups under
  # `<slug>`. Flat files (`people/garry-tan.md`) get a single
  # "_flat" sub-group rendered without a header.
  @doc false
  def subgroup_notes(notes, category) do
    notes
    |> Enum.group_by(&subgroup_for(&1, category))
    |> Enum.sort_by(fn {key, _} -> {key == "_flat", key} end)
  end

  defp subgroup_for(%{path: path}, category) do
    rest = String.replace_prefix(path, category <> "/", "")

    case String.split(rest, "/", parts: 2) do
      [_only] -> "_flat"
      [slug, _file] -> slug
    end
  end

  @doc false
  def filter_match?("", _note), do: true

  def filter_match?(q, %{path: path}) do
    String.contains?(String.downcase(path), String.downcase(q))
  end

  defp filter_params(cat, q, path) do
    [{"category", cat}, {"q", q}, {"path", path}]
    |> Enum.reject(fn {_k, v} -> v in [nil, ""] end)
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} brain={@brain} status={@status} section={:notes} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <div class="max-w-7xl mx-auto px-8 py-10">
          <div class="flex items-baseline justify-between mb-6">
            <div>
              <h1 class="display text-3xl tracking-tight">Notes</h1>
              <p class="text-sm opacity-60 mt-1">
                Pages your brain has written, filed under gbrain's
                canonical layout.
                <span :if={@notes != []}>
                  <span class="opacity-50">·</span> {length(@notes)} total
                </span>
              </p>
            </div>
            <button
              phx-click="refresh"
              class="text-xs opacity-60 hover:opacity-100 transition-opacity"
            >
              Refresh
            </button>
          </div>

          <%= cond do %>
            <% @load_error -> %>
              <.error_panel reason={@load_error} status={@status} />
            <% @notes == [] -> %>
              <.empty_state />
            <% true -> %>
              <div class="grid grid-cols-1 md:grid-cols-[180px_280px_1fr] gap-6">
                <.category_list
                  categories={@categories}
                  active={@active_category}
                  brain={@brain}
                />
                <.note_list
                  category={@active_category}
                  categories={@categories}
                  filter={@filter}
                  brain={@brain}
                  selected={@selected}
                />
                <.note_view selected={@selected} rendered={@rendered} />
              </div>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  attr :categories, :list, required: true
  attr :active, :string, required: true
  attr :brain, :map, required: true

  defp category_list(assigns) do
    ~H"""
    <nav class="flex flex-col gap-0.5 min-w-0">
      <h2 class="text-xs uppercase tracking-wide opacity-50 mb-2 px-2">
        Sections
      </h2>
      <.link
        :for={{id, meta} <- @categories}
        patch={~p"/workspace/brains/#{@brain.id}/notes?category=#{id}"}
        class={[
          "flex items-baseline justify-between px-2 py-1.5 rounded text-sm transition-colors",
          if(@active == id,
            do: "bg-base-content/5 text-base-content",
            else: "text-base-content/70 hover:text-base-content hover:bg-base-content/5"
          )
        ]}
      >
        <span class="truncate">{meta.label}</span>
        <span class="opacity-50 text-xs ml-2 shrink-0">{meta.count}</span>
      </.link>
    </nav>
    """
  end

  attr :category, :string, required: true
  attr :categories, :list, required: true
  attr :filter, :string, required: true
  attr :brain, :map, required: true
  attr :selected, :any, required: true

  defp note_list(assigns) do
    notes = notes_for_category(assigns.categories, assigns.category)
    filtered = Enum.filter(notes, &filter_match?(assigns.filter, &1))
    subgroups = subgroup_notes(filtered, assigns.category)

    assigns =
      assign(assigns, subgroups: subgroups, total: length(notes), filtered: length(filtered))

    ~H"""
    <div class="flex flex-col min-w-0 gap-3">
      <form phx-change="filter" class="m-0">
        <input
          type="text"
          name="q"
          value={@filter}
          placeholder="Filter…"
          aria-label="Filter notes"
          class="w-full text-sm px-3 py-1.5 rounded border border-base-content/15 bg-transparent placeholder:opacity-40 focus:outline-none focus:border-base-content/40 focus:ring-2 focus:ring-base-content/30"
          autocomplete="off"
        />
      </form>

      <%= if @subgroups == [] do %>
        <p class="text-sm opacity-40 px-2">
          <%= if @filter != "" do %>
            No matches.
          <% else %>
            Nothing here yet.
          <% end %>
        </p>
      <% else %>
        <nav class="flex flex-col gap-4 min-w-0">
          <section :for={{slug, ns} <- @subgroups} class="min-w-0">
            <h3
              :if={slug != "_flat"}
              class="text-xs uppercase tracking-wide opacity-50 mb-1 px-2"
            >
              {slug}
            </h3>
            <ul class="flex flex-col gap-0.5">
              <li :for={n <- ns}>
                <.link
                  patch={
                    ~p"/workspace/brains/#{@brain.id}/notes?#{filter_params(@category, @filter, n.path)}"
                  }
                  class={[
                    "block px-3 py-1.5 rounded text-sm transition-colors truncate",
                    if(@selected && @selected.path == n.path,
                      do: "bg-base-content/5 text-base-content",
                      else: "text-base-content/70 hover:text-base-content hover:bg-base-content/5"
                    )
                  ]}
                >
                  {note_label(n.path)}
                </.link>
              </li>
            </ul>
          </section>
        </nav>
      <% end %>

      <p :if={@filter != ""} class="text-xs opacity-40 px-2 mt-1">
        {@filtered} of {@total} matching
      </p>
    </div>
    """
  end

  defp notes_for_category(categories, active) do
    case Enum.find(categories, fn {id, _} -> id == active end) do
      {_, %{notes: ns}} -> ns
      nil -> []
    end
  end

  attr :selected, :any, required: true
  attr :rendered, :any, required: true

  defp note_view(assigns) do
    ~H"""
    <article class="min-w-0">
      <%= if @selected do %>
        <div class="text-xs opacity-50 mb-3 truncate">{@selected.path}</div>
        <div class="prose max-w-none">
          {@rendered}
        </div>
      <% else %>
        <p class="text-sm opacity-50">Pick a note to read.</p>
      <% end %>
    </article>
    """
  end

  defp empty_state(assigns) do
    ~H"""
    <div class="rounded-lg border border-base-content/10 p-10 text-center">
      <p class="display text-xl">Nothing here yet.</p>
      <p class="mt-2 text-base-content/60 text-sm">
        Ask your brain to monitor a site, summarize a source, or take
        notes — anything it writes will show up here.
      </p>
    </div>
    """
  end

  attr :reason, :any, required: true
  attr :status, :atom, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-4 rounded-lg border border-warning/30 bg-warning/5 text-sm">
      <p class="font-medium">Couldn't load notes.</p>
      <p class="opacity-70 mt-1">{error_message(@reason, @status)}</p>
    </div>
    """
  end

  defp note_label(path) do
    path
    |> Path.basename()
    |> String.replace_suffix(".md", "")
  end

  defp error_message(:no_machine, _),
    do: "This brain hasn't been provisioned yet."

  defp error_message(:no_external_id, _),
    do: "Brain isn't running yet — wait for provisioning to finish, then refresh."

  defp error_message(reason, _), do: "Couldn't reach the brain: #{inspect(reason)}"
end
