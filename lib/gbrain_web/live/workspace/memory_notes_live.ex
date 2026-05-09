defmodule GBrainWeb.Workspace.MemoryNotesLive do
  @moduledoc """
  Two-pane notes view for a Memory: sidebar lists pages via the MCP
  `list_pages` tool, main pane renders the selected page's markdown
  via `get_page`. No filter, no tree, no chat — keeps the V1 surface
  small. The Memory exposes everything else through MCP, so power
  users can plug their own agent in via `/brains/:id/mcp`.
  """

  use GBrainWeb, :live_view

  alias GBrain.Memories
  alias GBrainWeb.Workspace.MemoryAccess
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"memory_id" => memory_id}, _session, socket) do
    case MemoryAccess.authorize(socket.assigns[:current_user], memory_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, memory, org} ->
        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Notes")
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> load_pages()}
    end
  end

  @impl true
  def handle_params(params, _uri, socket) do
    case params["slug"] do
      slug when is_binary(slug) and slug != "" ->
        {:noreply, load_page(socket, slug)}

      _ ->
        case socket.assigns[:pages] do
          [first | _] -> {:noreply, load_page(socket, first.slug)}
          _ -> {:noreply, assign(socket, selected: nil, rendered: nil)}
        end
    end
  end

  defp load_pages(socket) do
    case Memories.list_pages(socket.assigns.memory, limit: 100) do
      {:ok, pages} ->
        normalized =
          pages
          |> Enum.map(fn p ->
            %{
              slug: Map.get(p, "slug"),
              title: Map.get(p, "title") || Map.get(p, "slug"),
              type: Map.get(p, "type") || "note",
              updated_at: Map.get(p, "updated_at")
            }
          end)
          |> Enum.sort_by(& &1.updated_at, :desc)

        socket
        |> assign(:pages, normalized)
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:pages, [])
        |> assign(:load_error, inspect(reason))
    end
  end

  defp load_page(socket, slug) do
    case Memories.get_page(socket.assigns.memory, slug) do
      {:ok, page} ->
        body = Map.get(page, "compiled_truth") || Map.get(page, "content") || ""

        rendered = render_markdown(body)

        assign(socket,
          selected: %{slug: slug, title: Map.get(page, "title", slug), body: body},
          rendered: rendered
        )

      {:error, _reason} ->
        socket
        |> put_flash(:error, "Couldn't read that page.")
        |> assign(selected: nil, rendered: nil)
    end
  end

  defp render_markdown(body) when is_binary(body) do
    case Earmark.as_html(body, compact_output: true) do
      {:ok, html, _} -> Phoenix.HTML.raw(html)
      {:error, html, _} -> Phoenix.HTML.raw(html)
    end
  end

  defp render_markdown(_), do: ""

  @impl true
  def render(assigns) do
    ~H"""
    <main class="max-w-6xl mx-auto px-6 py-8">
      <.page_header eyebrow="Brain" title={@memory.name}>
        <:subtitle>
          {length(@pages || [])} pages.
          <%= if @load_error do %>
            <span class="text-error/80">{@load_error}</span>
          <% end %>
        </:subtitle>
      </.page_header>

      <div class="mt-8 grid grid-cols-1 md:grid-cols-[18rem_minmax(0,1fr)] gap-6">
        <aside class="md:sticky md:top-8 md:max-h-[calc(100vh-4rem)] md:overflow-y-auto">
          <ul class="divide-y divide-base-content/10 border border-base-content/10 rounded">
            <li :for={page <- @pages} class="">
              <.link
                patch={~p"/workspace/brains/#{@memory.id}/notes/#{page.slug}"}
                class={[
                  "block px-4 py-3 hover:bg-base-content/5",
                  @selected && @selected.slug == page.slug && "bg-base-content/10"
                ]}
              >
                <div class="text-sm font-medium truncate">{page.title}</div>
                <div class="text-xs opacity-60 truncate">{page.slug}</div>
              </.link>
            </li>
            <li :if={@pages == []} class="px-4 py-6 text-sm opacity-60">
              No pages yet. Connect an agent over MCP to start writing.
            </li>
          </ul>
        </aside>

        <article>
          <%= if @selected do %>
            <h2 class="display text-2xl tracking-tight mb-4">{@selected.title}</h2>
            <div class="chat-prose prose max-w-none">{@rendered}</div>
          <% else %>
            <p class="opacity-60">Select a page from the sidebar.</p>
          <% end %>
        </article>
      </div>
    </main>
    """
  end
end
