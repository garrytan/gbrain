defmodule GBrainWeb.Workspace.HarnessNotesLive do
  @moduledoc """
  Markdown pages the in-container agent has written to the brain's
  volume under `/data/brain/`. Read-only viewer over gbrain's
  canonical brain tree — people, companies, meetings, concepts,
  civic, sources, media — whatever the agent has filed via brain-ops.

  Layout: a search-over-file-tree sidebar on the left (collapsible
  directories via native `<details>`), a rendered-markdown pane on
  the right. Selected file is in the URL so links are shareable.

  Why a tree, not a "sections + filtered list" two-column thing:
  the data already has hierarchy (full relative paths). One sidebar
  with search at the top scales from 1 file to hundreds without
  changing shape, and matches the file-browser mental model every
  user already has.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.{HarnessAccess, LoadError}
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    user = socket.assigns[:current_user]

    case HarnessAccess.authorize(user, harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        harness = Harnesses.with_runtime(harness)

        {:ok,
         socket
         |> assign(:page_title, "#{harness.name} — Notes")
         |> assign(:user, user)
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> assign(:filter, "")
         |> load_notes()}
    end
  end

  @impl true
  def handle_params(params, _uri, socket) do
    socket = assign(socket, :filter, params["q"] || "")

    # Path can come either as URL segments (`/notes/people/garry.md`)
    # via the `*path` route param, or as a `?path=` query param for
    # backward compat with shared old-style links.
    path =
      case params["path"] do
        segs when is_list(segs) and segs != [] -> Enum.join(segs, "/")
        s when is_binary(s) and s != "" -> s
        _ -> nil
      end

    case path do
      path when is_binary(path) ->
        {:noreply, load_note(socket, path)}

      _ ->
        # Auto-select the most recent note on default load so the
        # right pane is never empty when there's something to read.
        # Brain runtime returns notes sorted by mtime desc.
        case socket.assigns[:notes] do
          [first | _] -> {:noreply, load_note(socket, first.path)}
          _ -> {:noreply, assign(socket, selected: nil, rendered: nil)}
        end
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_notes(socket)}
  end

  @impl true
  def handle_event("filter", %{"q" => q}, socket) do
    %{harness: harness, selected: selected} = socket.assigns
    selected_path = selected && selected.path

    {:noreply,
     socket
     |> assign(:filter, q)
     |> push_patch(to: note_path(harness, selected_path, q), replace: true)}
  end

  defp load_notes(socket) do
    case Harnesses.list_notes(socket.assigns.harness) do
      {:ok, notes} ->
        socket
        |> assign(:notes, notes)
        |> assign(:load_error, nil)

      {:error, reason} ->
        msg = error_message(reason, socket.assigns.harness)

        socket
        |> assign(:notes, [])
        |> assign(:load_error, msg)
    end
  end

  # Two known-good reasons get a user-friendly explanation without
  # involving Sentry — they're intentional UX states, not system
  # failures. Anything else is unexpected: report and use the generic
  # fallback so we never leak a raw reason to the UI.
  defp error_message(:no_machine, _harness),
    do: "This brain hasn't been provisioned yet."

  defp error_message(:no_external_id, _harness),
    do: "Agent isn't running yet — wait for provisioning to finish, then refresh."

  defp error_message(reason, harness),
    do: LoadError.report(reason, harness, :notes)

  defp load_note(socket, path) do
    case Harnesses.read_note(socket.assigns.harness, path) do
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

  # ── Tree builder ───────────────────────────────────────────────────

  @doc """
  Turns a flat `[%{path: "a/b/c.md", bytes:, mtime:}, ...]` list into
  a nested tree of `%{type: :dir | :file, ...}` nodes. Directories
  sort before files at every level; alphabetical within type.

  Public for unit testing.
  """
  @spec build_tree([map()]) :: [map()]
  def build_tree(notes) when is_list(notes) do
    notes
    |> Enum.reduce(%{}, fn note, acc ->
      insert_path(acc, String.split(note.path, "/"), note)
    end)
    |> tree_to_list("")
  end

  defp insert_path(acc, [filename], note) do
    Map.put(acc, {:file, filename}, note)
  end

  defp insert_path(acc, [dir | rest], note) do
    existing = Map.get(acc, {:dir, dir}, %{})
    Map.put(acc, {:dir, dir}, insert_path(existing, rest, note))
  end

  defp tree_to_list(map, prefix) do
    dirs =
      map
      |> Enum.filter(&match?({{:dir, _}, _}, &1))
      |> Enum.sort_by(fn {{:dir, name}, _} -> name end)
      |> Enum.map(fn {{:dir, name}, children} ->
        full = if prefix == "", do: name, else: prefix <> "/" <> name

        %{
          type: :dir,
          name: name,
          path: full,
          children: tree_to_list(children, full)
        }
      end)

    files =
      map
      |> Enum.filter(&match?({{:file, _}, _}, &1))
      |> Enum.sort_by(fn {{:file, name}, _} -> name end)
      |> Enum.map(fn {{:file, filename}, note} ->
        %{
          type: :file,
          name: String.replace_suffix(filename, ".md", ""),
          path: note.path,
          note: note
        }
      end)

    dirs ++ files
  end

  @doc """
  True when the subtree rooted at `node` contains a file whose path
  matches `selected_path`. Used to keep the user's current location
  expanded as the page renders.
  """
  @spec subtree_contains?(map() | nil, String.t() | nil) :: boolean()
  def subtree_contains?(_, nil), do: false
  def subtree_contains?(%{type: :file, path: p}, p), do: true
  def subtree_contains?(%{type: :file}, _), do: false

  def subtree_contains?(%{type: :dir, children: children}, selected) do
    Enum.any?(children, &subtree_contains?(&1, selected))
  end

  def subtree_contains?(nil, _), do: false

  @doc false
  def filter_match?("", _note), do: true

  def filter_match?(q, %{path: path}) do
    String.contains?(String.downcase(path), String.downcase(q))
  end

  # Build the canonical URL for a note view. `path` lives in URL
  # segments so links look like `/workspace/harnesses/5/notes/people/x.md`
  # instead of `…/notes?path=people%2Fx.md`. Filter is a query param
  # since it doesn't change the resource being viewed.
  @doc false
  def note_path(harness, path, filter \\ "") do
    base =
      case path do
        nil -> ~p"/workspace/harnesses/#{harness.id}/notes"
        "" -> ~p"/workspace/harnesses/#{harness.id}/notes"
        p when is_binary(p) -> path_with_segments(harness, p)
      end

    case filter do
      "" -> base
      nil -> base
      q -> base <> "?" <> URI.encode_query(q: q)
    end
  end

  # Encode each path segment so any disallowed-but-present character
  # round-trips correctly. URI.encode leaves safe chars (alphanum,
  # `-`, `.`, `_`) alone.
  defp path_with_segments(harness, path) do
    encoded =
      path
      |> String.split("/")
      |> Enum.map_join("/", &URI.encode/1)

    "/workspace/harnesses/#{harness.id}/notes/" <> encoded
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    notes = assigns[:notes] || []

    filtered =
      case assigns[:filter] do
        q when is_binary(q) and q != "" ->
          Enum.filter(notes, &filter_match?(q, &1))

        _ ->
          notes
      end

    tree = build_tree(filtered)
    selected_path = assigns[:selected] && assigns.selected.path

    assigns =
      assigns
      |> assign(:tree, tree)
      |> assign(:selected_path, selected_path)
      |> assign(:total, length(notes))
      |> assign(:filtered_count, length(filtered))

    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={:notes} />

      <%= cond do %>
        <% @load_error -> %>
          <main
            id="main-content"
            class="flex-1 min-w-0 overflow-y-auto px-8 py-10"
          >
            <.page_header eyebrow={@harness.name} title="Notes">
              <:subtitle>
                Pages your brain has written, filed under gbrain's
                canonical layout.
              </:subtitle>
            </.page_header>
            <div class="mt-8 max-w-2xl">
              <.error_panel reason={@load_error} status={@status} />
            </div>
          </main>
        <% @notes == [] -> %>
          <main
            id="main-content"
            class="flex-1 min-w-0 overflow-y-auto px-8 py-10"
          >
            <.page_header eyebrow={@harness.name} title="Notes">
              <:subtitle>
                Pages your brain has written, filed under gbrain's
                canonical layout.
              </:subtitle>
            </.page_header>
            <div class="mt-8 max-w-2xl">
              <.empty_state />
            </div>
          </main>
        <% true -> %>
          <main
            id="main-content"
            class="flex-1 min-w-0 overflow-y-auto px-8 sm:px-12 py-10"
          >
            <article class="mx-auto max-w-3xl">
              <.note_view selected={@selected} rendered={@rendered} />
            </article>
          </main>
          <aside
            class="hidden md:flex w-72 shrink-0 border-l border-base-content/10 flex-col"
            aria-label="Notes index"
          >
            <.file_tree
              tree={@tree}
              total={@total}
              filtered_count={@filtered_count}
              filter={@filter}
              selected_path={@selected_path}
              harness={@harness}
            />
          </aside>
      <% end %>
    </div>
    """
  end

  # The whole left rail: search input, the tree, footer counts, and
  # the discreet refresh action. One column = one job.
  attr :tree, :list, required: true
  attr :total, :integer, required: true
  attr :filtered_count, :integer, required: true
  attr :filter, :string, required: true
  attr :selected_path, :any, required: true
  attr :harness, :map, required: true

  defp file_tree(assigns) do
    ~H"""
    <div class="flex flex-col h-full min-w-0">
      <div class="px-5 pt-6 pb-3">
        <p class="text-xs tracking-[0.2em] uppercase opacity-50 mb-3">Notes</p>
        <form phx-change="filter" phx-submit="filter" class="m-0">
          <label class="block">
            <span class="sr-only">Search notes</span>
            <input
              type="text"
              name="q"
              value={@filter}
              placeholder="Search…"
              aria-label="Search notes"
              class={[
                "w-full text-sm px-3 py-2 rounded-md bg-transparent",
                "border border-base-content/10 placeholder:opacity-40",
                "focus:outline-none focus:border-base-content/40 focus:ring-2 focus:ring-base-content/20",
                "transition-colors"
              ]}
              autocomplete="off"
            />
          </label>
        </form>
      </div>

      <div class="flex-1 min-h-0 overflow-y-auto px-3 pb-3">
        <%= if @tree == [] do %>
          <p class="text-sm opacity-50 px-2 mt-3">
            <%= if @filter != "" do %>
              No matches for <span class="font-medium">{@filter}</span>.
            <% else %>
              Nothing here yet.
            <% end %>
          </p>
        <% else %>
          <nav aria-label="Notes">
            <ul class="flex flex-col gap-0.5">
              <li :for={node <- @tree}>
                <.tree_node
                  node={node}
                  selected_path={@selected_path}
                  filter={@filter}
                  harness={@harness}
                  depth={0}
                />
              </li>
            </ul>
          </nav>
        <% end %>
      </div>

      <footer class="px-5 py-3 border-t border-base-content/10 flex items-center justify-between text-xs">
        <span class="opacity-50">
          <%= cond do %>
            <% @filter != "" -> %>
              {@filtered_count} of {@total}
            <% @total == 1 -> %>
              1 note
            <% true -> %>
              {@total} notes
          <% end %>
        </span>
        <button
          type="button"
          phx-click="refresh"
          class="opacity-50 hover:opacity-100 underline underline-offset-2 decoration-base-content/30 hover:decoration-base-content/70 transition-opacity"
        >
          Refresh
        </button>
      </footer>
    </div>
    """
  end

  # Recursive tree node. Native `<details>` for directory collapse —
  # works with no JS, ships keyboard semantics, and stays open across
  # filter changes when its subtree contains the selected file.
  attr :node, :map, required: true
  attr :selected_path, :any, required: true
  attr :filter, :string, required: true
  attr :harness, :map, required: true
  attr :depth, :integer, required: true

  defp tree_node(%{node: %{type: :dir}} = assigns) do
    open? =
      assigns.filter != "" or
        subtree_contains?(assigns.node, assigns.selected_path)

    assigns = assign(assigns, :open, open?)

    ~H"""
    <details class="group" open={@open}>
      <summary class={[
        "flex items-center gap-1.5 px-2 py-1 rounded text-sm cursor-pointer select-none",
        "list-none [&::-webkit-details-marker]:hidden",
        "text-base-content/65 hover:text-base-content hover:bg-base-content/[0.04]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/30 focus-visible:ring-offset-1 focus-visible:ring-offset-base-100"
      ]}>
        <svg
          class="size-3 shrink-0 transition-transform duration-150 group-open:rotate-90 opacity-50"
          viewBox="0 0 12 12"
          aria-hidden="true"
        >
          <path
            d="M4 2l4 4-4 4"
            stroke="currentColor"
            stroke-width="1.25"
            fill="none"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span class="truncate">{@node.name}</span>
      </summary>
      <ul class="ml-3 pl-2 border-l border-base-content/10 mt-0.5 mb-1 flex flex-col gap-0.5">
        <li :for={child <- @node.children}>
          <.tree_node
            node={child}
            selected_path={@selected_path}
            filter={@filter}
            harness={@harness}
            depth={@depth + 1}
          />
        </li>
      </ul>
    </details>
    """
  end

  defp tree_node(%{node: %{type: :file}} = assigns) do
    selected? = assigns.selected_path == assigns.node.path
    assigns = assign(assigns, :selected, selected?)

    ~H"""
    <.link
      patch={note_path(@harness, @node.path, @filter)}
      aria-current={@selected && "page"}
      class={[
        "flex items-center gap-1.5 px-2 py-1 rounded text-sm truncate transition-colors",
        if(@selected,
          do: "bg-base-content/[0.07] text-base-content",
          else: "text-base-content/70 hover:text-base-content hover:bg-base-content/[0.04]"
        )
      ]}
    >
      <span class="size-3 shrink-0" aria-hidden="true"></span>
      <span class="truncate">{@node.name}</span>
    </.link>
    """
  end

  attr :selected, :any, required: true
  attr :rendered, :any, required: true

  defp note_view(assigns) do
    ~H"""
    <div class="min-w-0">
      <%= if @selected do %>
        <p class="text-xs tracking-[0.2em] uppercase opacity-50 mb-4 truncate">
          {@selected.path}
        </p>
        <div class="chat-prose text-base leading-relaxed">
          {@rendered}
        </div>
      <% else %>
        <p class="text-sm opacity-50">Pick a note to read.</p>
      <% end %>
    </div>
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
      <p class="opacity-70 mt-1">{@reason}</p>
    </div>
    """
  end
end
