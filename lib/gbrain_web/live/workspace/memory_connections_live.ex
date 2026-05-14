defmodule GBrainWeb.Workspace.MemoryConnectionsLive do
  @moduledoc """
  Access page for a brain — mint, list, revoke per-agent MCP credentials.
  A "connection" in the literal HTTP/WS sense isn't what we store; we
  store the credential (id + token + MCP URL) that lets an agent open a
  connection. After a credential is minted the page becomes a full
  dedicated view with everything needed to wire it into an agent (name,
  token, MCP URL, sample config, password-manager save, download). The
  raw token is shown exactly once; after "Done" the page returns to the
  list, which only shows metadata.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrain.Memories
  alias GBrain.Memories.MCPSessions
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
        # Two host bases: the one a human/external agent reaches (the
        # canonical public URL — what we show in the UI), and the one
        # a tenant container reaches the mothership on (host.docker.
        # internal in dev, public hostname in prod). The displayed
        # MCP / SSE URLs use the public base because that's what the
        # user copies into their agent config; the in-container
        # `Attach to harness` action uses the tenant base because
        # `localhost:4300` from inside a harness container resolves to
        # the container, not the host.
        public_base = GBrainWeb.Endpoint.url()
        tenant_base = tenant_base_url()
        mcp_url = public_base <> "/brains/#{memory.id}/mcp"
        sse_url = public_base <> "/brains/#{memory.id}/sse"
        tenant_sse_url = tenant_base <> "/brains/#{memory.id}/sse"

        if connected?(socket) do
          Phoenix.PubSub.subscribe(GBrain.PubSub, MCPSessions.topic(memory.id))
        end

        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Access")
         |> assign(:user, user)
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:status, Memories.derive_status(memory))
         |> assign(:mcp_url, mcp_url)
         |> assign(:sse_url, sse_url)
         |> assign(:tenant_sse_url, tenant_sse_url)
         |> assign(:new_name, "")
         |> assign(:minted, nil)
         |> assign(:attach_log, [])
         |> reload_harnesses()
         |> reload_clients()}
    end
  end

  # The URL a tenant container uses to reach the mothership. In dev
  # that's `host.docker.internal:4300`; in deployed targets the
  # canonical public hostname. Mirrors the same lookup that
  # `Harnesses` + `Memories` already do for the inference proxy
  # endpoint baked into tenant env vars.
  defp tenant_base_url do
    case Application.get_env(:gbrain, :inference)[:tenant_base_url] do
      url when is_binary(url) and url != "" -> String.trim_trailing(url, "/")
      _ -> "http://host.docker.internal:4300"
    end
  end

  defp reload_harnesses(socket) do
    org = socket.assigns.org

    harnesses =
      org
      |> Harnesses.list_for_org()
      |> Enum.map(&Harnesses.with_runtime/1)
      |> Enum.filter(fn h -> Harnesses.derive_status(h) == :running end)

    assign(socket, :harnesses, harnesses)
  end

  defp reload_clients(socket) do
    all = Memories.list_all_external_clients(socket.assigns.memory)
    {active, revoked} = Enum.split_with(all, &is_nil(&1.revoked_at))

    socket
    |> assign(:active_clients, active)
    |> assign(:revoked_clients, revoked)
    |> assign_session_counts()
  end

  defp assign_session_counts(socket) do
    sessions = MCPSessions.list_for_memory(socket.assigns.memory.id)

    counts =
      Enum.reduce(sessions, %{}, fn %{external_client_id: cid}, acc ->
        Map.update(acc, cid, 1, &(&1 + 1))
      end)

    assign(socket, :session_counts, counts)
  end

  @impl true
  def handle_event("update_name", %{"name" => name}, socket) do
    {:noreply, assign(socket, :new_name, name)}
  end

  def handle_event("create", %{"name" => name}, socket) do
    case Memories.create_external_client(socket.assigns.memory, String.trim(name)) do
      {:ok, raw_token, client} ->
        minted = %{name: client.name, token: raw_token}

        {:noreply,
         socket
         |> assign(:minted, minted)
         |> assign(:new_name, "")
         |> reload_clients()
         # Persist the minted reveal in sessionStorage so a LiveView
         # reconnect (tab blur, laptop sleep, flaky wifi) doesn't drop
         # the token out from under the user mid-copy. Server-side we
         # never re-store the raw token; the JS hook stashes it and
         # pushes it back on reconnect via `restore_minted`.
         |> push_event("minted-persist", %{
           memory_id: socket.assigns.memory.id,
           minted: minted
         })}

      {:error, reason} ->
        {:noreply,
         put_flash(socket, :error, "Couldn't create the connection: #{inspect(reason)}")}
    end
  end

  # Fired by the MintedReveal JS hook on mount when it finds a stashed
  # mint for this memory in sessionStorage. Re-hydrates `:minted` so
  # the reveal screen survives reconnects.
  def handle_event("restore_minted", %{"name" => name, "token" => token}, socket) do
    {:noreply, assign(socket, :minted, %{name: name, token: token})}
  end

  def handle_event("dismiss_minted", _params, socket) do
    {:noreply,
     socket
     |> assign(:minted, nil)
     |> assign(:attach_log, [])
     |> push_event("minted-clear", %{memory_id: socket.assigns.memory.id})}
  end

  # The attach_log is a short audit trail of attach attempts shown to
  # the user while the just-created credentials view is open. Cap to
  # the last @attach_log_limit entries so a runaway script can't grow
  # LiveView state unbounded.
  @attach_log_limit 20

  def handle_event("attach", %{"harness_id" => harness_id}, socket) do
    minted = socket.assigns.minted
    memory = socket.assigns.memory
    # Tenant-facing URL — the harness's openclaw runs INSIDE a container,
    # so `localhost` and the canonical public URL both fail there. Use
    # the same base we feed tenants for the inference proxy.
    tenant_sse_url = socket.assigns.tenant_sse_url

    harness =
      socket.assigns.harnesses
      |> Enum.find(&(to_string(&1.id) == harness_id))

    cond do
      is_nil(minted) ->
        {:noreply, put_flash(socket, :error, "No token to attach. Mint one first.")}

      is_nil(harness) ->
        {:noreply, put_flash(socket, :error, "That harness is no longer running.")}

      true ->
        case Harnesses.attach_mcp_server(
               harness,
               "brain-#{memory.id}",
               tenant_sse_url,
               minted.token
             ) do
          {:ok, _output} ->
            entry = %{
              harness_name: harness.name,
              at: DateTime.utc_now(),
              status: :ok
            }

            {:noreply,
             socket
             |> assign(
               :attach_log,
               Enum.take([entry | socket.assigns.attach_log], @attach_log_limit)
             )
             |> put_flash(:info, "Attached #{memory.name} to #{harness.name}.")}

          {:error, reason} ->
            entry = %{
              harness_name: harness.name,
              at: DateTime.utc_now(),
              status: :error,
              reason: inspect(reason)
            }

            {:noreply,
             socket
             |> assign(
               :attach_log,
               Enum.take([entry | socket.assigns.attach_log], @attach_log_limit)
             )
             |> put_flash(:error, "Couldn't attach: #{inspect(reason)}")}
        end
    end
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

  def handle_event("disable", %{"id" => id}, socket) do
    toggle_client(socket, id, false, "Disabled.")
  end

  def handle_event("enable", %{"id" => id}, socket) do
    toggle_client(socket, id, true, "Enabled.")
  end

  defp toggle_client(socket, id, enabled, flash_msg) do
    client = Enum.find(socket.assigns.active_clients, &(to_string(&1.id) == id))

    if client do
      _ = Memories.set_external_client_enabled(client, enabled)
      {:noreply, socket |> reload_clients() |> put_flash(:info, flash_msg)}
    else
      {:noreply, socket}
    end
  end

  # ── PubSub: live session count ────────────────────────────────────

  @impl true
  def handle_info({:session_opened, _payload}, socket) do
    {:noreply, assign_session_counts(socket)}
  end

  def handle_info({:session_closed, _payload}, socket) do
    {:noreply, assign_session_counts(socket)}
  end

  def handle_info(_msg, socket), do: {:noreply, socket}

  @impl true
  def render(assigns) do
    ~H"""
    <div
      id={"memory-connections-#{@memory.id}"}
      data-memory-id={@memory.id}
      phx-hook="MintedReveal"
      class="h-dvh flex bg-base-100 text-base-content"
    >
      <.sidebar user={@user} memory={@memory} status={@status} section={:connections} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          memory={@memory}
          status={@status}
          section={:connections}
        />

        <%= if @minted do %>
          <.connection_created
            memory={@memory}
            minted={@minted}
            mcp_url={@mcp_url}
            sse_url={@sse_url}
            harnesses={@harnesses}
            attach_log={@attach_log}
          />
        <% else %>
          <.connections_list
            memory={@memory}
            new_name={@new_name}
            active_clients={@active_clients}
            revoked_clients={@revoked_clients}
            session_counts={@session_counts}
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
  attr :session_counts, :map, required: true

  defp connections_list(assigns) do
    ~H"""
    <div class="max-w-3xl mx-auto px-6 sm:px-8 py-12 md:py-16">
      <.page_header title="Access">
        <:subtitle>
          Let other agents — Claude Desktop, ChatGPT, your own claw — read and
          write this brain over MCP. Mint a token per agent; revoke any of them
          at any time without affecting the others.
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
              <div class="flex items-center gap-2">
                <span class="text-sm truncate">{c.name}</span>
                <.connection_state_badge
                  enabled={c.enabled}
                  sessions={Map.get(@session_counts, c.id, 0)}
                />
              </div>
              <div class="text-xs text-base-content/55 mt-0.5">
                {format_meta(c)}
              </div>
            </div>
            <div class="flex items-center gap-3 shrink-0">
              <button
                :if={c.enabled}
                type="button"
                phx-click="disable"
                phx-value-id={c.id}
                class="text-sm underline underline-offset-4 hover:opacity-80 min-h-[44px] px-2"
                aria-label={"Disable #{c.name}"}
              >
                Disable
              </button>
              <button
                :if={not c.enabled}
                type="button"
                phx-click="enable"
                phx-value-id={c.id}
                class="text-sm underline underline-offset-4 hover:opacity-80 min-h-[44px] px-2"
                aria-label={"Enable #{c.name}"}
              >
                Enable
              </button>
              <button
                type="button"
                phx-click="revoke"
                phx-value-id={c.id}
                class="text-sm text-error/80 underline underline-offset-4 hover:text-error min-h-[44px] px-2"
                aria-label={"Revoke #{c.name}"}
              >
                Revoke
              </button>
            </div>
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

  # ── Live-state badge ─────────────────────────────────────────────

  attr :enabled, :boolean, required: true
  attr :sessions, :integer, required: true

  defp connection_state_badge(assigns) do
    ~H"""
    <span
      :if={not @enabled}
      class="inline-flex items-center gap-1 rounded-full bg-base-content/10 text-base-content/60 px-2 py-0.5 text-xs"
    >
      Disabled
    </span>
    <span
      :if={@enabled and @sessions > 0}
      class="inline-flex items-center gap-1.5 rounded-full bg-success/10 text-success px-2 py-0.5 text-xs"
      title={"#{@sessions} active session#{if @sessions == 1, do: "", else: "s"}"}
    >
      <span class="inline-block w-1.5 h-1.5 rounded-full bg-success animate-pulse" aria-hidden="true" />
      Connected{if @sessions > 1, do: " (#{@sessions})", else: ""}
    </span>
    """
  end

  # ── Just-created view (full-page takeover) ───────────────────────

  attr :memory, :map, required: true
  attr :minted, :map, required: true
  attr :mcp_url, :string, required: true
  attr :sse_url, :string, required: true
  attr :harnesses, :list, required: true
  attr :attach_log, :list, required: true

  defp connection_created(assigns) do
    assigns =
      assigns
      |> assign(:auth_header, "Authorization: Bearer " <> assigns.minted.token)
      |> assign(
        :claude_config,
        claude_desktop_config(assigns.memory, assigns.minted, assigns.mcp_url)
      )
      |> assign(
        :openclaw_config,
        openclaw_config(assigns.memory, assigns.minted, assigns.sse_url)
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
          <dt class="text-base-content/55">Legacy SSE endpoint</dt>
          <dd class="break-all"><code class="text-sm">{@sse_url}</code></dd>
          <dt class="text-base-content/55">Auth header</dt>
          <dd class="break-all"><code class="text-sm">{@auth_header}</code></dd>
          <dt class="text-base-content/55">Transports</dt>
          <dd>Streamable HTTP (Claude, ChatGPT) · Legacy SSE (openclaw)</dd>
        </dl>
      </section>

      <%!-- Save / download --%>
      <section class="mt-12" aria-labelledby="created-save">
        <h2 id="created-save" class="display text-xl tracking-tight">Save the credentials</h2>
        <p class="text-sm text-base-content/60 mt-1">
          We won't show this token again.
        </p>

        <div class="mt-4 flex flex-col sm:flex-row gap-3 sm:items-start">
          <%!--
            Plain HTML form (not Phoenix `<.form>` — phx-submit would
            intercept before the password-manager extension's submit
            listener fires). 1Password / Bitwarden / browser-native
            password managers detect "saveable credentials" by:
              1. A real <form action="…">
              2. With autocomplete="username" and autocomplete="new-password" fields
              3. That fires a submit event
            We let the submit event reach the password manager via the
            bubble phase, then preventDefault() stops navigation. The
            credentials are sr-only (off-screen but in the accessibility
            + autofill tree); type="hidden" inputs are skipped by most
            password managers.
          --%>
          <form
            id={"save-credentials-form-#{@minted.name}"}
            phx-hook="SaveCredentials"
            action="#save-credentials"
            method="post"
            autocomplete="on"
            class="contents"
          >
            <label class="sr-only" for="save-credentials-username">
              Connection name
            </label>
            <input
              id="save-credentials-username"
              type="text"
              name="username"
              autocomplete="username"
              value={@save_label}
              readonly
              tabindex="-1"
              class="sr-only"
            />
            <label class="sr-only" for="save-credentials-url">URL</label>
            <input
              id="save-credentials-url"
              type="url"
              name="url"
              autocomplete="url"
              value={@mcp_url}
              readonly
              tabindex="-1"
              class="sr-only"
            />
            <label class="sr-only" for="save-credentials-password">
              Bearer token
            </label>
            <input
              id="save-credentials-password"
              type="password"
              name="password"
              autocomplete="new-password"
              value={@minted.token}
              readonly
              tabindex="-1"
              class="sr-only"
            />
            <.primary_button type="submit">Save to password manager</.primary_button>
          </form>

          <a
            href={@download_href}
            download={@download_filename}
            class="inline-flex items-center justify-center min-h-[44px] px-5 rounded-full border border-base-content/25 hover:border-base-content/55 text-sm font-medium transition-colors"
          >
            Download credentials
          </a>
        </div>

        <p class="mt-3 text-xs text-base-content/50">
          "Save to password manager" submits the credentials so 1Password,
          Bitwarden, or your browser's built-in manager can offer to save
          them. "Download credentials" gets you a JSON file with everything
          below.
        </p>
      </section>

      <%!-- Sample config: Claude Desktop --%>
      <section class="mt-12" aria-labelledby="created-claude">
        <h2 id="created-claude" class="display text-xl tracking-tight">Claude Desktop</h2>
        <p class="text-sm text-base-content/60 mt-1">
          Add this block to your Claude Desktop MCP config
          (<code class="text-xs">claude_desktop_config.json</code>).
          Configs for Claude Code, ChatGPT, Cursor, and curl are in the <.link
            navigate="/docs/brain/connect"
            class="underline underline-offset-4 hover:opacity-80"
          >connect-an-agent docs</.link>.
        </p>
        <pre class="mt-3 p-4 rounded bg-base-content/10 text-xs overflow-x-auto"><%= @claude_config %></pre>
      </section>

      <%!-- Sample config: openclaw --%>
      <section class="mt-12" aria-labelledby="created-openclaw">
        <h2 id="created-openclaw" class="display text-xl tracking-tight">openclaw</h2>
        <p class="text-sm text-base-content/60 mt-1">
          openclaw uses the legacy SSE endpoint. Run this inside your
          openclaw runtime to register the brain.
        </p>
        <pre class="mt-3 p-4 rounded bg-base-content/10 text-xs overflow-x-auto"><%= @openclaw_config %></pre>
      </section>

      <%!-- Attach to a harness in this org --%>
      <section
        :if={@harnesses != []}
        class="mt-12"
        aria-labelledby="created-attach"
      >
        <h2 id="created-attach" class="display text-xl tracking-tight">
          Attach to a harness
        </h2>
        <p class="text-sm text-base-content/60 mt-1">
          Wire this connection into one of your harnesses in a single click.
          We'll configure the harness's openclaw to use this brain — the
          agent inside gets the token, you never have to copy it out.
        </p>

        <ul class="mt-4 divide-y divide-base-content/10 border-y border-base-content/10">
          <li
            :for={h <- @harnesses}
            class="flex items-center justify-between gap-4 py-3"
          >
            <div class="min-w-0">
              <div class="text-sm truncate">{h.name}</div>
              <div :if={attached?(@attach_log, h.name)} class="text-xs text-success mt-0.5">
                Attached
              </div>
            </div>
            <button
              type="button"
              phx-click="attach"
              phx-value-harness_id={h.id}
              class="text-sm underline underline-offset-4 hover:opacity-80 min-h-[44px] px-2"
              aria-label={"Attach #{@memory.name} to #{h.name}"}
            >
              {if attached?(@attach_log, h.name), do: "Re-attach", else: "Attach"}
            </button>
          </li>
        </ul>

        <ul :if={@attach_log != []} class="mt-4 space-y-1">
          <li
            :for={entry <- @attach_log}
            class={[
              "text-xs",
              entry.status == :ok && "text-success",
              entry.status == :error && "text-error"
            ]}
          >
            <%= if entry.status == :ok do %>
              ✓ Attached to {entry.harness_name}
            <% else %>
              ✗ {entry.harness_name}: {entry.reason}
            <% end %>
          </li>
        </ul>
      </section>

      <p :if={@harnesses == []} class="mt-12 text-sm text-base-content/55">
        No running harnesses in this org yet — provision one from the
        workspace to attach this brain to it without copying the token by
        hand.
      </p>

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

  defp attached?(attach_log, harness_name) do
    Enum.any?(attach_log, &(&1.harness_name == harness_name and &1.status == :ok))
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

  defp openclaw_config(memory, minted, sse_url) do
    body =
      Jason.encode!(
        %{
          "url" => sse_url,
          "headers" => %{"Authorization" => "Bearer #{minted.token}"}
        },
        pretty: true
      )

    "openclaw mcp set #{slug(memory.name)} '#{body}'"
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

    # Percent-encode (URI.encode), NOT form-encode (URI.encode_www_form).
    # Form-encoding turns every space into `+`; browsers downloading a
    # data: URL preserve those `+` chars literally because nothing on
    # the data-URL path treats `+` as a space. Result: every space in
    # the pretty-printed JSON would land in the downloaded file as `+`,
    # which is what the user reported. Plain percent-encoding (%20)
    # round-trips through the browser cleanly.
    "data:application/json;charset=utf-8," <>
      URI.encode(Jason.encode!(payload, pretty: true))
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
