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
        if connected?(socket) and memory.machine_id do
          Phoenix.PubSub.subscribe(GBrain.PubSub, GBrain.Machines.health_topic(memory.machine_id))
        end

        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Notes")
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> assign(:show_connect_form, false)
         |> assign(:new_client_name, "")
         |> assign(:minted_token, nil)
         |> assign(:external_clients, Memories.list_external_clients(memory))
         |> assign_health()
         |> load_pages()}
    end
  end

  @impl true
  def handle_info({:health_change, derived}, socket) do
    {:noreply,
     assign(socket,
       health_status: derived.status,
       health_reason: derived.reason,
       health_layer: derived.layer
     )}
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
  def handle_event("show_connect_form", _params, socket) do
    {:noreply,
     socket
     |> assign(:show_connect_form, true)
     |> assign(:minted_token, nil)}
  end

  def handle_event("hide_connect_form", _params, socket) do
    {:noreply,
     socket
     |> assign(:show_connect_form, false)
     |> assign(:new_client_name, "")
     |> assign(:minted_token, nil)}
  end

  def handle_event("update_name", %{"name" => name}, socket) do
    {:noreply, assign(socket, :new_client_name, name)}
  end

  def handle_event("mint_client", %{"name" => name}, socket) do
    case Memories.create_external_client(socket.assigns.memory, String.trim(name)) do
      {:ok, raw_token, client} ->
        {:noreply,
         socket
         |> assign(:minted_token, %{name: client.name, token: raw_token})
         |> assign(:new_client_name, "")
         |> assign(:external_clients, Memories.list_external_clients(socket.assigns.memory))}

      {:error, reason} ->
        {:noreply, socket |> put_flash(:error, "Couldn't mint a token: #{inspect(reason)}")}
    end
  end

  def handle_event("revoke_client", %{"id" => id}, socket) do
    client = Enum.find(socket.assigns.external_clients, &(to_string(&1.id) == id))

    if client do
      _ = Memories.revoke_external_client(client)

      {:noreply,
       socket
       |> assign(:external_clients, Memories.list_external_clients(socket.assigns.memory))
       |> put_flash(:info, "Revoked.")}
    else
      {:noreply, socket}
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
          <span class="inline-flex items-center gap-3">
            <.health_pill status={@health_status} reason={@health_reason} show_reason={true} />
            <span>{length(@pages || [])} pages.</span>
            <span :if={@load_error} class="text-error/80">{@load_error}</span>
          </span>
        </:subtitle>
      </.page_header>

      <section class="mt-6 border border-base-content/10 rounded p-5">
        <header class="flex items-center justify-between">
          <div>
            <h2 class="text-sm font-medium">Connect an external agent</h2>
            <p class="text-xs opacity-60 mt-1">
              Mint a token your agent can use to read and write through MCP.
            </p>
          </div>
          <button
            :if={!@show_connect_form && !@minted_token}
            type="button"
            phx-click="show_connect_form"
            class="text-sm underline underline-offset-4 opacity-80 hover:opacity-100"
          >
            + New token
          </button>
        </header>

        <div :if={@show_connect_form && !@minted_token} class="mt-4">
          <form phx-submit="mint_client" phx-change="update_name" class="flex gap-3">
            <input
              type="text"
              name="name"
              value={@new_client_name}
              placeholder="Claude Desktop"
              class="flex-1 min-h-[44px] px-3 rounded border border-base-content/20 bg-base-100 text-sm"
              required
            />
            <button
              type="submit"
              class="min-h-[44px] px-4 rounded bg-base-content text-base-100 text-sm font-medium hover:bg-base-content/90"
            >
              Mint
            </button>
            <button
              type="button"
              phx-click="hide_connect_form"
              class="min-h-[44px] px-4 text-sm opacity-70 hover:opacity-100"
            >
              Cancel
            </button>
          </form>
        </div>

        <div
          :if={@minted_token}
          class="mt-4 rounded border border-warning/40 bg-warning/5 p-4"
        >
          <p class="text-sm font-medium">{@minted_token.name} — copy this token now</p>
          <p class="text-xs opacity-70 mt-1">
            We won't show it again. If you lose it, revoke this entry and mint a new one.
          </p>
          <pre class="mt-3 p-3 rounded bg-base-content/10 text-xs overflow-x-auto"><%= @minted_token.token %></pre>
          <p class="mt-3 text-xs opacity-70">
            Endpoint: <code>{"/brains/#{@memory.id}/mcp"}</code>
            · Auth: <code>Authorization: Bearer …</code>
          </p>
          <button
            type="button"
            phx-click="hide_connect_form"
            class="mt-4 text-sm underline underline-offset-4"
          >
            Done
          </button>
        </div>

        <ul
          :if={@external_clients != []}
          class="mt-4 divide-y divide-base-content/10 border-t border-base-content/10"
        >
          <li
            :for={client <- @external_clients}
            class="flex items-center justify-between py-3"
          >
            <div>
              <div class="text-sm">{client.name}</div>
              <div class="text-xs opacity-60">
                Created {Calendar.strftime(client.inserted_at, "%Y-%m-%d")}
              </div>
            </div>
            <button
              type="button"
              phx-click="revoke_client"
              phx-value-id={client.id}
              class="text-sm text-error/80 underline underline-offset-4 hover:text-error"
            >
              Revoke
            </button>
          </li>
        </ul>
      </section>

      <div class="mt-6 grid grid-cols-1 md:grid-cols-[18rem_minmax(0,1fr)] gap-6">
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
