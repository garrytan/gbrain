defmodule GBrainWeb.Workspace.MemoryConnectionsLive do
  @moduledoc """
  Connections page for a brain — create, list, revoke per-agent MCP
  connections. After a connection is created the page becomes a full
  dedicated view with everything needed to wire the connection into
  an agent (name, token, MCP URL, sample config, password-manager save,
  download). The raw token is shown exactly once; after "Done" the page
  returns to the list, which only shows metadata.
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
        mcp_url = GBrainWeb.Endpoint.url() <> "/brains/#{memory.id}/mcp"

        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Connections")
         |> assign(:user, user)
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:status, Memories.derive_status(memory))
         |> assign(:mcp_url, mcp_url)
         |> assign(:new_name, "")
         |> assign(:minted, nil)
         |> reload_clients()}
    end
  end

  defp reload_clients(socket) do
    all = Memories.list_all_external_clients(socket.assigns.memory)
    {active, revoked} = Enum.split_with(all, &is_nil(&1.revoked_at))
    socket |> assign(:active_clients, active) |> assign(:revoked_clients, revoked)
  end

  @impl true
  def handle_event("update_name", %{"name" => name}, socket) do
    {:noreply, assign(socket, :new_name, name)}
  end

  def handle_event("create", %{"name" => name}, socket) do
    case Memories.create_external_client(socket.assigns.memory, String.trim(name)) do
      {:ok, raw_token, client} ->
        {:noreply,
         socket
         |> assign(:minted, %{name: client.name, token: raw_token})
         |> assign(:new_name, "")
         |> reload_clients()}

      {:error, reason} ->
        {:noreply,
         put_flash(socket, :error, "Couldn't create the connection: #{inspect(reason)}")}
    end
  end

  def handle_event("dismiss_minted", _params, socket) do
    {:noreply, assign(socket, :minted, nil)}
  end

  def handle_event("noop", _params, socket) do
    # Form-submit no-op. The form exists so password managers detect
    # the new-password field and offer to save on submit.
    {:noreply, socket}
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

        <%= if @minted do %>
          <.connection_created memory={@memory} minted={@minted} mcp_url={@mcp_url} />
        <% else %>
          <.connections_list
            memory={@memory}
            new_name={@new_name}
            active_clients={@active_clients}
            revoked_clients={@revoked_clients}
          />
        <% end %>
      </main>
    </div>
    """
  end

  # ── List view ────────────────────────────────────────────────────

  attr :memory, :map, required: true
  attr :new_name, :string, required: true
  attr :active_clients, :list, required: true
  attr :revoked_clients, :list, required: true

  defp connections_list(assigns) do
    ~H"""
    <div class="max-w-3xl mx-auto px-6 sm:px-8 py-12 md:py-16">
      <.page_header title="Connections">
        <:subtitle>
          Let other agents — Claude Desktop, ChatGPT, your own claw — read and
          write this brain over MCP. Each connection gets its own token; revoke
          any of them at any time without affecting the others.
        </:subtitle>
      </.page_header>

      <section class="mt-10" aria-labelledby="connections-create">
        <h2 id="connections-create" class="display text-xl tracking-tight">
          New connection
        </h2>
        <p class="text-sm text-base-content/60 mt-1">
          Give the connection a name you'll recognise (e.g. "My Claude Desktop"
          or "scheduled-research bot").
        </p>

        <.form
          for={%{}}
          as={:form}
          phx-submit="create"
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
          <.primary_button>Create connection</.primary_button>
        </.form>
      </section>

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
          No active connections. Create one above to let an agent in.
        </p>
      </section>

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
    """
  end

  # ── Just-created view (full-page takeover) ───────────────────────

  attr :memory, :map, required: true
  attr :minted, :map, required: true
  attr :mcp_url, :string, required: true

  defp connection_created(assigns) do
    assigns =
      assigns
      |> assign(:auth_header, "Authorization: Bearer " <> assigns.minted.token)
      |> assign(
        :claude_config,
        claude_desktop_config(assigns.memory, assigns.minted, assigns.mcp_url)
      )
      |> assign(:download_href, download_href(assigns.memory, assigns.minted, assigns.mcp_url))
      |> assign(:download_filename, download_filename(assigns.memory, assigns.minted))
      |> assign(:save_label, "#{assigns.memory.name} · #{assigns.minted.name}")

    ~H"""
    <div class="max-w-3xl mx-auto px-6 sm:px-8 py-12 md:py-16">
      <p class="text-sm text-base-content/55">Connection created</p>
      <h1 class="display text-3xl sm:text-4xl tracking-tight mt-1">
        {@minted.name}
      </h1>
      <p class="mt-3 text-base-content/70">
        Wire this into the agent that should read and write {@memory.name}.
        The token is shown once — copy it now or download the credentials below.
        If you lose it, revoke this connection and create a new one.
      </p>

      <%!-- Token + endpoint --%>
      <section class="mt-10" aria-labelledby="created-token">
        <h2 id="created-token" class="display text-xl tracking-tight">Token</h2>
        <p class="text-sm text-base-content/60 mt-1">
          Send this on every request as <code>Authorization: Bearer …</code>.
        </p>
        <pre class="mt-3 p-4 rounded bg-base-content/10 text-sm overflow-x-auto select-all"><%= @minted.token %></pre>

        <dl class="mt-6 grid grid-cols-1 sm:grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
          <dt class="text-base-content/55">MCP endpoint</dt>
          <dd class="break-all"><code class="text-sm">{@mcp_url}</code></dd>
          <dt class="text-base-content/55">Auth header</dt>
          <dd class="break-all"><code class="text-sm">{@auth_header}</code></dd>
          <dt class="text-base-content/55">Transport</dt>
          <dd>HTTP POST · JSON-RPC 2.0 (MCP)</dd>
        </dl>
      </section>

      <%!-- Save / download --%>
      <section class="mt-12" aria-labelledby="created-save">
        <h2 id="created-save" class="display text-xl tracking-tight">Save the credentials</h2>
        <p class="text-sm text-base-content/60 mt-1">
          We won't show this token again.
        </p>

        <div class="mt-4 flex flex-col sm:flex-row gap-3 sm:items-start">
          <.form
            for={%{}}
            as={:save}
            phx-submit="noop"
            class="contents"
            autocomplete="on"
          >
            <input type="hidden" name="username" autocomplete="username" value={@save_label} />
            <input
              type="hidden"
              name="url"
              autocomplete="url"
              value={@mcp_url}
            />
            <input
              type="password"
              name="password"
              autocomplete="new-password"
              value={@minted.token}
              readonly
              tabindex="-1"
              aria-hidden="true"
              class="sr-only"
            />
            <.primary_button>Add to 1Password</.primary_button>
          </.form>

          <a
            href={@download_href}
            download={@download_filename}
            class="inline-flex items-center justify-center min-h-[44px] px-5 rounded-full border border-base-content/25 hover:border-base-content/55 text-sm font-medium transition-colors"
          >
            Download credentials
          </a>
        </div>

        <p class="mt-3 text-xs text-base-content/50">
          "Add to 1Password" submits the credentials to your browser's password
          manager (1Password, Bitwarden, the built-in browser one) so it can
          save the entry. "Download credentials" gets you a JSON file with
          everything below.
        </p>
      </section>

      <%!-- Sample config --%>
      <section class="mt-12" aria-labelledby="created-claude">
        <h2 id="created-claude" class="display text-xl tracking-tight">Claude Desktop</h2>
        <p class="text-sm text-base-content/60 mt-1">
          Add this block to your Claude Desktop MCP config
          (<code class="text-xs">claude_desktop_config.json</code>).
        </p>
        <pre class="mt-3 p-4 rounded bg-base-content/10 text-xs overflow-x-auto"><%= @claude_config %></pre>
      </section>

      <div class="mt-12 border-t border-base-content/10 pt-6">
        <button
          type="button"
          phx-click="dismiss_minted"
          class="text-sm underline underline-offset-4 hover:opacity-80"
        >
          Done — back to connections
        </button>
      </div>
    </div>
    """
  end

  # ── Helpers ──────────────────────────────────────────────────────

  defp format_meta(client) do
    created = Calendar.strftime(client.inserted_at, "%Y-%m-%d")

    case Map.get(client, :last_used_at) do
      %DateTime{} = at ->
        "Created #{created} · Last used #{Calendar.strftime(at, "%Y-%m-%d %H:%M UTC")}"

      _ ->
        "Created #{created} · Never used"
    end
  end

  defp claude_desktop_config(memory, minted, mcp_url) do
    Jason.encode!(
      %{
        "mcpServers" => %{
          slug(memory.name) => %{
            "url" => mcp_url,
            "headers" => %{"Authorization" => "Bearer #{minted.token}"}
          }
        }
      },
      pretty: true
    )
  end

  defp download_href(memory, minted, mcp_url) do
    payload = %{
      "connection_name" => minted.name,
      "brain" => memory.name,
      "mcp_url" => mcp_url,
      "auth_token" => minted.token,
      "auth_header" => "Authorization: Bearer #{minted.token}",
      "claude_desktop_config" => %{
        "mcpServers" => %{
          slug(memory.name) => %{
            "url" => mcp_url,
            "headers" => %{"Authorization" => "Bearer #{minted.token}"}
          }
        }
      }
    }

    "data:application/json;charset=utf-8," <>
      URI.encode_www_form(Jason.encode!(payload, pretty: true))
  end

  defp download_filename(memory, minted) do
    "#{slug(memory.name)}-#{slug(minted.name)}.json"
  end

  defp slug(name) do
    name
    |> String.downcase()
    |> String.replace(~r/[^a-z0-9]+/, "-")
    |> String.trim("-")
    |> case do
      "" -> "brain"
      s -> s
    end
  end
end
