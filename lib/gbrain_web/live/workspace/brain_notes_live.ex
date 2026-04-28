defmodule GBrainWeb.Workspace.BrainNotesLive do
  @moduledoc """
  Markdown notes the in-container agent has written to the brain's
  volume under `/data/notes/`. Read-only viewer — recipes (e.g.
  `monitor-a-site-hosted`) write briefs there; this page lets the user
  read them without opening chat.

  Notes are grouped by their first path segment, which by convention is
  a watch slug (e.g. `watches/sf-rules-committee/2026-04-22--abc.md`
  groups under "sf-rules-committee"). Anything at the top level falls
  into "Other".

  Selecting a file is a query-param navigation so the URL is
  shareable across an org.
  """

  use GBrainWeb, :live_view

  alias GBrain.Brains
  alias GBrainWeb.Workspace.BrainAccess
  import GBrainWeb.Workspace.BrainSidebar.Components

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    user = socket.assigns[:current_user]

    case BrainAccess.authorize(user, brain_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, brain, _org} ->
        brain = Brains.with_runtime(brain)

        {:ok,
         socket
         |> assign(:page_title, "#{brain.name} — Notes")
         |> assign(:user, user)
         |> assign(:brain, brain)
         |> assign(:status, Brains.derive_status(brain))
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> load_notes()}
    end
  end

  @impl true
  def handle_params(params, _uri, socket) do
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

  defp load_notes(socket) do
    case Brains.list_notes(socket.assigns.brain) do
      {:ok, notes} ->
        socket
        |> assign(:notes, notes)
        |> assign(:groups, group_notes(notes))
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:notes, [])
        |> assign(:groups, [])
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

  # Group by first path segment. Notes shaped like
  # `watches/<slug>/<file>.md` group under `<slug>`. Anything else
  # lands in "Other". Returns `[{group_name, [note, ...]}, ...]`,
  # group_name "_other" sorted last.
  defp group_notes(notes) do
    notes
    |> Enum.group_by(&group_for/1)
    |> Enum.sort_by(fn {name, _} -> {name == "_other", name} end)
  end

  defp group_for(%{path: path}) do
    case String.split(path, "/", parts: 3) do
      ["watches", slug, _rest] -> slug
      _ -> "_other"
    end
  end

  defp group_label("_other"), do: "Other"
  defp group_label(slug), do: slug

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} brain={@brain} status={@status} section={:notes} />

      <main class="flex-1 min-w-0 overflow-y-auto">
        <div class="max-w-5xl mx-auto px-8 py-10">
          <div class="flex items-baseline justify-between mb-6">
            <div>
              <h1 class="display text-3xl tracking-tight">Notes</h1>
              <p class="text-sm opacity-60 mt-1">
                Markdown briefs your brain has written.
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
              <div class="grid grid-cols-1 md:grid-cols-[260px_1fr] gap-8">
                <.note_list groups={@groups} brain={@brain} selected={@selected} />
                <.note_view selected={@selected} rendered={@rendered} />
              </div>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  attr :groups, :list, required: true
  attr :brain, :map, required: true
  attr :selected, :any, required: true

  defp note_list(assigns) do
    ~H"""
    <nav class="flex flex-col gap-6 min-w-0">
      <section :for={{group, notes} <- @groups} class="min-w-0">
        <h2 class="text-xs uppercase tracking-wide opacity-50 mb-2">
          {group_label(group)}
        </h2>
        <ul class="flex flex-col gap-0.5">
          <li :for={n <- notes}>
            <.link
              patch={~p"/workspace/brains/#{@brain.id}/notes?path=#{n.path}"}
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
    """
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

  # The filename, minus the `.md` extension. Date prefixes are kept —
  # they're how the agent orders briefs, and stripping them would lose
  # signal in the list.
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
