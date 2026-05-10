defmodule GBrainWeb.Workspace.MemoryNotesLive do
  @moduledoc """
  Notes view for a brain. Two-column layout: page list on the left,
  selected page's markdown on the right. Wraps in the brain sidebar
  shell (Notes / Connections / Settings nav + status pill) so users
  can move between brain surfaces without losing context.

  External-token mint UI lives on `MemoryConnectionsLive` — keeps
  this page focused on reading content.
  """

  use GBrainWeb, :live_view

  alias GBrain.Memories
  alias GBrainWeb.Workspace.MemoryAccess
  import GBrainWeb.Workspace.MemorySidebar.Components

  @impl true
  def mount(%{"memory_id" => memory_id}, _session, socket) do
    case MemoryAccess.authorize(socket.assigns[:current_user], memory_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, memory, org} ->
        if connected?(socket) and memory.machine_id do
          Phoenix.PubSub.subscribe(GBrain.PubSub, GBrain.Machines.health_topic(memory.machine_id))
        end

        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Notes")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> assign(:status, Memories.derive_status(memory))
         |> assign_health()
         |> load_pages()}
    end
  end

  @impl true
  def handle_info({:health_change, derived}, socket) do
    {:noreply,
     socket
     |> assign(
       health_status: derived.status,
       health_reason: derived.reason,
       health_layer: derived.layer
     )
     |> assign(:status, Memories.derive_status(socket.assigns.memory))}
  end

  defp assign_health(socket) do
    machine = Memories.current_machine(socket.assigns.memory)
    health = machine && Memories.get_health(machine)

    socket
    |> assign(:health_status, (health && health.status) || :unknown)
    |> assign(:health_reason, health && health.reason)
    |> assign(:health_layer, health && health.layer)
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
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} memory={@memory} status={@status} section={:notes} />

      <main id="main-content" class="flex-1 min-w-0 overflow-hidden flex flex-col">
        <.mobile_brain_topbar
          user={@user}
          memory={@memory}
          status={@status}
          section={:notes}
        />

        <%!-- Status banner: only when not :running. Tells the user
              what's wrong without making them hunt for the pill. --%>
        <div
          :if={@status not in [:running, :no_machine]}
          class={[
            "px-6 py-3 border-b border-base-content/10 text-sm",
            status_banner_class(@status)
          ]}
          role="status"
        >
          <span class="font-medium">{status_banner_title(@status)}</span>
          <span :if={@health_reason} class="ml-2 text-base-content/70">{@health_reason}</span>
        </div>

        <%= if @pages == [] do %>
          <.empty_state memory={@memory} load_error={@load_error} />
        <% else %>
          <div class="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[18rem_minmax(0,1fr)] divide-x divide-base-content/10">
            <aside class="overflow-y-auto">
              <ul class="divide-y divide-base-content/10">
                <li :for={page <- @pages}>
                  <.link
                    patch={~p"/workspace/brains/#{@memory.id}/notes/#{page.slug}"}
                    class={[
                      "block px-5 py-3 hover:bg-base-content/5 transition-colors",
                      @selected && @selected.slug == page.slug && "bg-base-content/10"
                    ]}
                  >
                    <div class="text-sm font-medium truncate">{page.title}</div>
                    <div class="text-xs text-base-content/55 truncate mt-0.5">{page.slug}</div>
                  </.link>
                </li>
              </ul>
            </aside>

            <article class="overflow-y-auto px-6 sm:px-10 py-10">
              <%= if @selected do %>
                <header class="mb-6">
                  <h1 class="display text-3xl tracking-tight">{@selected.title}</h1>
                </header>
                <div class="chat-prose prose max-w-none">{@rendered}</div>
              <% else %>
                <p class="text-base-content/55">Select a page from the sidebar.</p>
              <% end %>
            </article>
          </div>
        <% end %>
      </main>
    </div>
    """
  end

  attr :memory, :map, required: true
  attr :load_error, :string, default: nil

  defp empty_state(assigns) do
    ~H"""
    <div class="flex-1 flex items-center justify-center p-8">
      <div class="max-w-lg text-center">
        <p class="display text-2xl tracking-tight">Your brain is ready.</p>
        <p class="mt-3 text-base-content/65 text-sm">
          Notes appear here once an agent writes them via MCP.
          Connect Claude Desktop, ChatGPT, or your own agent to start writing.
        </p>

        <p :if={@load_error} class="mt-3 text-error text-xs">
          Couldn't load pages: {@load_error}
        </p>

        <.link
          navigate={~p"/workspace/brains/#{@memory.id}/connections"}
          class="inline-flex items-center justify-center min-h-[44px] mt-6 px-5 rounded-md bg-base-content text-base-100 text-sm font-medium hover:bg-base-content/90 transition-colors"
        >
          Connect an agent
        </.link>
      </div>
    </div>
    """
  end

  defp status_banner_class(:degraded), do: "bg-warning/10 text-warning-content"
  defp status_banner_class(:unreachable), do: "bg-error/10 text-error"
  defp status_banner_class(:provisioning), do: "bg-base-content/5"
  defp status_banner_class(_), do: "bg-base-content/5"

  defp status_banner_title(:degraded), do: "This brain is degraded."
  defp status_banner_title(:unreachable), do: "This brain is offline."
  defp status_banner_title(:provisioning), do: "Provisioning…"
  defp status_banner_title(:upgrading), do: "Upgrading…"
  defp status_banner_title(:starting), do: "Starting up…"
  defp status_banner_title(other), do: "Status: #{other}"
end
