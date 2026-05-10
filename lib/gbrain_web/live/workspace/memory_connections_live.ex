defmodule GBrainWeb.Workspace.MemoryConnectionsLive do
  @moduledoc """
  Connections page for a brain — mint, list, revoke per-agent MCP
  tokens. The mint flow surfaces the raw token exactly once on
  success; after that only the metadata (name, created, last used,
  revoked) is visible. Revocation is one-click; revoked rows move
  to a collapsed audit-log section.
  """

  use GBrainWeb, :live_view

  alias GBrain.Memories
  alias GBrainWeb.Workspace.MemoryAccess
  import GBrainWeb.Workspace.MemorySidebar.Components
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"memory_id" => memory_id}, _session, socket) do
    user = socket.assigns[:current_user]

    case MemoryAccess.authorize(user, memory_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, memory, org} ->
        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Connections")
         |> assign(:user, user)
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:status, Memories.derive_status(memory))
         |> assign(:show_form, false)
         |> assign(:new_name, "")
         |> assign(:minted, nil)
         |> reload_clients()}
    end
  end

  defp reload_clients(socket) do
    all = Memories.list_external_clients(socket.assigns.memory)
    {active, revoked} = Enum.split_with(all, &is_nil(&1.revoked_at))
    socket |> assign(:active_clients, active) |> assign(:revoked_clients, revoked)
  end

  @impl true
  def handle_event("show_form", _params, socket) do
    {:noreply, socket |> assign(:show_form, true) |> assign(:minted, nil)}
  end

  def handle_event("hide_form", _params, socket) do
    {:noreply,
     socket |> assign(:show_form, false) |> assign(:new_name, "") |> assign(:minted, nil)}
  end

  def handle_event("update_name", %{"name" => name}, socket) do
    {:noreply, assign(socket, :new_name, name)}
  end

  def handle_event("mint", %{"name" => name}, socket) do
    case Memories.create_external_client(socket.assigns.memory, String.trim(name)) do
      {:ok, raw_token, client} ->
        {:noreply,
         socket
         |> assign(:minted, %{name: client.name, token: raw_token})
         |> assign(:new_name, "")
         |> assign(:show_form, false)
         |> reload_clients()}

      {:error, reason} ->
        {:noreply, put_flash(socket, :error, "Couldn't mint a token: #{inspect(reason)}")}
    end
  end

  def handle_event("revoke", %{"id" => id}, socket) do
    client = Enum.find(socket.assigns.active_clients, &(to_string(&1.id) == id))

    if client do
      _ = Memories.revoke_external_client(client)
      {:noreply, socket |> reload_clients() |> put_flash(:info, "Revoked.")}
    else
      {:noreply, socket}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} memory={@memory} status={@status} section={:connections} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          memory={@memory}
          status={@status}
          section={:connections}
        />

        <div class="max-w-3xl mx-auto px-6 sm:px-8 py-12 md:py-16">
          <.page_header title="Connections">
            <:subtitle>
              Let other agents — Claude Desktop, ChatGPT, your own claw — read and
              write this brain over MCP. Each connection gets its own token; revoke
              any of them at any time without affecting the others.
            </:subtitle>
          </.page_header>

          <%!-- Mint a new connection --%>
          <section class="mt-10" aria-labelledby="connections-mint">
            <h2 id="connections-mint" class="display text-xl tracking-tight">
              New connection
            </h2>
            <p class="text-sm text-base-content/60 mt-1">
              Give the connection a name you'll recognise (e.g. "My Claude Desktop"
              or "scheduled-research bot").
            </p>

            <.minted_token :if={@minted} memory={@memory} minted={@minted} myself={nil} />

            <.form
              :if={!@minted}
              for={%{}}
              as={:form}
              phx-submit="mint"
              phx-change="update_name"
              class="mt-4 flex flex-col sm:flex-row gap-3 sm:items-start"
            >
              <div class="flex-1">
                <input
                  type="text"
                  name="name"
                  value={@new_name}
                  placeholder="My Claude Desktop"
                  required
                  aria-label="Connection name"
                  class="block w-full rounded-md border border-base-content/20 bg-base-100 px-3.5 py-2.5 text-base focus:border-base-content/55 focus:outline-none focus:ring-1 focus:ring-base-content/20 transition-colors"
                />
              </div>
              <.primary_button>Mint token</.primary_button>
            </.form>
          </section>

          <%!-- Active connections --%>
          <section class="mt-12" aria-labelledby="connections-active">
            <h2 id="connections-active" class="display text-xl tracking-tight">
              Active connections
              <span class="text-base-content/40 text-base font-normal ml-1">
                ({length(@active_clients)})
              </span>
            </h2>

            <ul
              :if={@active_clients != []}
              class="mt-4 divide-y divide-base-content/10 border-y border-base-content/10"
            >
              <li
                :for={c <- @active_clients}
                class="flex items-center justify-between gap-4 py-4"
              >
                <div class="min-w-0">
                  <div class="text-sm truncate">{c.name}</div>
                  <div class="text-xs text-base-content/55 mt-0.5">
                    {format_meta(c)}
                  </div>
                </div>
                <button
                  type="button"
                  phx-click="revoke"
                  phx-value-id={c.id}
                  class="text-sm text-error/80 underline underline-offset-4 hover:text-error min-h-[44px] px-2"
                  aria-label={"Revoke #{c.name}"}
                >
                  Revoke
                </button>
              </li>
            </ul>

            <p :if={@active_clients == []} class="mt-4 text-sm text-base-content/55">
              No active connections. Mint one above to let an agent in.
            </p>
          </section>

          <%!-- Revoked, collapsed --%>
          <details
            :if={@revoked_clients != []}
            class="mt-10 border-t border-base-content/10 pt-6"
          >
            <summary class="text-sm text-base-content/60 cursor-pointer hover:text-base-content">
              Revoked connections ({length(@revoked_clients)})
            </summary>
            <ul class="mt-4 divide-y divide-base-content/10 border-y border-base-content/10">
              <li
                :for={c <- @revoked_clients}
                class="py-3 text-sm text-base-content/55"
              >
                <div class="truncate">{c.name}</div>
                <div class="text-xs mt-0.5">
                  Revoked {Calendar.strftime(c.revoked_at, "%Y-%m-%d")}
                </div>
              </li>
            </ul>
          </details>
        </div>
      </main>
    </div>
    """
  end

  attr :memory, :map, required: true
  attr :minted, :map, required: true
  attr :myself, :any, default: nil

  defp minted_token(assigns) do
    ~H"""
    <div
      class="mt-4 rounded-md border border-warning/40 bg-warning/5 p-4 sm:p-5"
      role="alert"
      aria-live="polite"
    >
      <p class="text-sm font-medium">
        {@minted.name} — copy this token now
      </p>
      <p class="text-xs text-base-content/65 mt-1">
        We won't show it again. If you lose it, revoke this connection and mint a new one.
      </p>
      <pre class="mt-3 p-3 rounded bg-base-content/10 text-xs overflow-x-auto"><%= @minted.token %></pre>

      <dl class="mt-4 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
        <dt class="text-base-content/55">MCP endpoint</dt>
        <dd><code class="text-xs">/brains/{@memory.id}/mcp</code></dd>
        <dt class="text-base-content/55">Auth header</dt>
        <dd><code class="text-xs">Authorization: Bearer &lt;token&gt;</code></dd>
      </dl>

      <button
        type="button"
        phx-click="hide_form"
        class="mt-4 text-sm underline underline-offset-4 hover:opacity-80"
      >
        Done
      </button>
    </div>
    """
  end

  defp format_meta(client) do
    created = Calendar.strftime(client.inserted_at, "%Y-%m-%d")

    case Map.get(client, :last_used_at) do
      %DateTime{} = at ->
        "Created #{created} · Last used #{Calendar.strftime(at, "%Y-%m-%d %H:%M UTC")}"

      _ ->
        "Created #{created} · Never used"
    end
  end
end
