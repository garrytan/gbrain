defmodule GBrainWeb.DevCmdKLive do
  @moduledoc """
  Server-rendered cmd+K palette. Mounted via `live_render/2` in
  `root.html.heex` so it's available on every page.

  ## Why a LiveView (not client JS)

  The list of tools, the filtering, and the dispatch all live in
  Elixir — see `GBrainWeb.Dev.Tools`. The browser side is a thin
  hook (`assets/js/app.js → DevCmdK`) that just opens/closes the
  dialog and forwards POSTs the LV asks for (sign-in, sign-out —
  things that need a session-cookie write the LV can't do over WS).

  No client-side JSON state. Adding a tool = adding an entry to
  `Tools.list/0`. The palette picks it up automatically.

  ## Lifecycle

  1. `mount/3` runs the dev-only tripwire and assigns the root
     tool list.
  2. User opens with cmd+K (handled by the JS hook).
  3. Each keystroke fires `phx-keyup="filter"` → server filters →
     re-renders the list. LiveView's diff means only the changed
     bits are sent.
  4. Click / Enter fires `phx-click="run"` → server calls the
     tool's `run` thunk → handle the result (navigate, push event
     to the hook, open a sub-list, …).
  """

  use GBrainWeb, :live_view

  alias GBrainWeb.Dev.Tools
  alias GBrainWeb.Dev.Tools.Tool

  @impl true
  def mount(_params, _session, socket) do
    GBrainWeb.DevOnly.ensure!()

    socket =
      socket
      |> assign(:active, 0)
      |> assign_root_scope()

    {:ok, socket, layout: false}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <dialog
      id="cmdk-dialog"
      phx-hook="DevCmdK"
      aria-label="Dev command palette"
      class="fixed inset-0 m-auto bg-transparent backdrop:bg-black/40 backdrop:backdrop-blur-sm w-[min(560px,calc(100vw-2rem))] max-h-[70vh] p-0 outline-none"
    >
      <div class="rounded-xl border border-base-content/15 bg-base-100 shadow-2xl overflow-hidden flex flex-col">
        <div class="px-4 py-3 border-b border-base-content/10 flex items-center gap-3">
          <span aria-hidden="true" class="text-base-content/40 text-sm">
            {if @scope == :root, do: "⌘K", else: "↑"}
          </span>
          <%!--
            value/keydown handling lives in the JS hook (DevCmdK):
            arrow + enter + escape get pushed as discrete events
            without phx-debounce in the way, and the input owns its
            own text so user typing isn't racing a server round-trip.
            Filter still goes phx-keyup → server.
          --%>
          <input
            id="cmdk-input"
            type="text"
            placeholder={@placeholder}
            autocomplete="off"
            spellcheck="false"
            phx-keyup="filter"
            phx-update="ignore"
            aria-controls="cmdk-list"
            aria-autocomplete="list"
            class="flex-1 bg-transparent border-0 outline-none text-base placeholder:text-base-content/40"
          />
          <kbd class="text-[10px] font-mono px-1.5 py-0.5 rounded border border-base-content/15 text-base-content/50">
            {if @scope == :root, do: "esc", else: "esc · back"}
          </kbd>
        </div>

        <ul
          id="cmdk-list"
          role="listbox"
          aria-label="Dev actions"
          class="overflow-y-auto py-1.5"
        >
          <li
            :for={{tool, i} <- Enum.with_index(@matches)}
            role="option"
            id={"cmdk-item-#{i}"}
            phx-click="run"
            phx-value-i={i}
            aria-selected={if i == @active, do: "true", else: "false"}
            class={[
              "flex items-center gap-3 px-4 py-2.5 cursor-pointer text-sm hover:bg-base-content/5",
              if(i == @active, do: "bg-base-content/10 hover:bg-base-content/10")
            ]}
          >
            <span class="flex-1">{tool.label}</span>
            <span :if={tool.hint} class="text-xs font-mono text-base-content/45">
              {tool.hint}
            </span>
          </li>
        </ul>

        <p :if={@matches == []} class="px-4 py-6 text-center text-sm text-base-content/50">
          No matches.
        </p>
      </div>
    </dialog>
    """
  end

  @impl true
  def handle_event("filter", %{"value" => q}, socket) do
    {:noreply, socket |> assign(:query, q) |> recompute_matches()}
  end

  @impl true
  def handle_event("nav", %{"dir" => "down"}, socket) do
    last = max(length(socket.assigns.matches) - 1, 0)
    {:noreply, assign(socket, :active, min(socket.assigns.active + 1, last))}
  end

  def handle_event("nav", %{"dir" => "up"}, socket) do
    {:noreply, assign(socket, :active, max(socket.assigns.active - 1, 0))}
  end

  @impl true
  def handle_event("select", _payload, socket), do: run_active(socket)

  @impl true
  def handle_event("back", _payload, socket) do
    case socket.assigns.scope do
      :root ->
        {:noreply, push_event(socket, "cmdk:close", %{})}

      _ ->
        {:noreply, socket |> assign_root_scope() |> push_event("cmdk:clear-input", %{})}
    end
  end

  @impl true
  def handle_event("run", %{"i" => i}, socket) do
    socket
    |> assign(:active, String.to_integer(i))
    |> run_active()
  end

  @impl true
  def handle_event("opened", _payload, socket) do
    # Reset the palette to its empty root scope every time the user
    # summons it — stale filters across sessions would be confusing.
    {:noreply, socket |> assign_root_scope()}
  end

  # ── Internals ───────────────────────────────────────────────────

  defp run_active(socket) do
    case Enum.at(socket.assigns.matches, socket.assigns.active) do
      %Tool{run: run} -> dispatch(run.(), socket)
      _ -> {:noreply, socket}
    end
  end

  defp dispatch({:navigate, url}, socket) do
    {:noreply, redirect(socket, to: url)}
  end

  defp dispatch({:post, url, params}, socket) do
    csrf = Plug.CSRFProtection.get_csrf_token()

    payload = %{
      url: url,
      params: Map.put(params, "_csrf_token", csrf)
    }

    {:noreply, push_event(socket, "cmdk:post", payload)}
  end

  defp dispatch({:sub, items}, socket) do
    {:noreply,
     socket
     |> assign(:scope, :sub)
     |> assign(:tools, items)
     |> assign(:placeholder, "Filter…")
     |> assign(:query, "")
     |> assign(:active, 0)
     |> recompute_matches()
     |> push_event("cmdk:clear-input", %{})}
  end

  defp dispatch({:flash, _kind, _msg}, socket) do
    # Flash via session would require redirect — handle when we add
    # a real "no-op but tell the user" tool. Silent for now.
    {:noreply, socket}
  end

  defp assign_root_scope(socket) do
    socket
    |> assign(:scope, :root)
    |> assign(:tools, Tools.list())
    |> assign(:placeholder, "Run a dev action…")
    |> assign(:query, "")
    |> recompute_matches()
  end

  defp recompute_matches(socket) do
    matches = Tools.filter(socket.assigns.tools, socket.assigns.query)
    last = max(length(matches) - 1, 0)
    socket |> assign(:matches, matches) |> assign(:active, min(socket.assigns.active, last))
  end
end
