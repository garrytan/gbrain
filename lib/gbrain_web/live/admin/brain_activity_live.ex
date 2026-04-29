defmodule GBrainWeb.Admin.BrainActivityLive do
  @moduledoc """
  Live tail of all brain↔mothership activity for an admin.

  Subscribes to `GBrain.Brains.AdminBus` for the brain at mount and
  appends every event to an in-memory buffer (capped — operators
  don't need a permanent log, they need to see what's happening
  *now*). When the buffer fills, the oldest events fall off.

  No persistence: if the LiveView dies and a new one mounts, the
  buffer starts empty. That's a deliberate choice — V1 trades
  history for simplicity. If a permanent log becomes useful later,
  the bus is the natural insertion point for a writer.
  """

  use GBrainWeb, :live_view

  alias GBrain.Brains
  alias GBrain.Brains.AdminBus

  @buffer_cap 500

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    case parse_id(brain_id) do
      {:ok, id} ->
        case Brains.get(id) do
          nil ->
            {:ok,
             socket
             |> put_flash(:error, "Brain not found.")
             |> redirect(to: ~p"/admin/brains")}

          brain ->
            brain = Brains.with_runtime(brain)
            if connected?(socket), do: AdminBus.subscribe(brain.id)

            {:ok,
             socket
             |> assign(:page_title, "admin · #{brain.name}")
             |> assign(:brain, brain)
             |> assign(:events, [])}
        end

      :error ->
        {:ok,
         socket
         |> put_flash(:error, "Brain not found.")
         |> redirect(to: ~p"/admin/brains")}
    end
  end

  @impl true
  def handle_info({:admin_event, event}, socket) do
    {:noreply, update(socket, :events, &prepend_capped(&1, event))}
  end

  defp prepend_capped(events, new_event) do
    [new_event | events] |> Enum.take(@buffer_cap)
  end

  defp buffer_cap, do: @buffer_cap

  defp parse_id(str) do
    case Integer.parse(str) do
      {n, ""} when n > 0 -> {:ok, n}
      _ -> :error
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col bg-base-100 text-base-content font-mono">
      <header class="border-b border-base-content/15 px-6 py-4 flex items-baseline justify-between">
        <div>
          <h1 class="text-lg">
            <.link navigate={~p"/admin/brains"} class="opacity-60 hover:opacity-100">admin</.link>
            <span class="opacity-30">/</span> brain #{@brain.id}
            <span class="opacity-50">— {@brain.name}</span>
          </h1>
          <p class="text-xs opacity-55 mt-1">
            org_id={@brain.org_id} · activity is live (not persisted)
          </p>
        </div>
        <p class="text-xs opacity-55">
          {length(@events)} / {buffer_cap()} events buffered
        </p>
      </header>

      <main class="flex-1 overflow-y-auto px-6 py-4">
        <p :if={@events == []} class="text-sm opacity-55">
          Waiting for events. Anything that happens to brain ##{@brain.id} appears here in real time.
        </p>

        <ul class="text-xs leading-relaxed">
          <li
            :for={event <- @events}
            class={[
              "border-l-2 pl-3 py-1 mb-1 break-words",
              kind_border(event.kind)
            ]}
          >
            <span class="opacity-50">{format_at(event.at)}</span>
            <span class={["ml-2 uppercase tracking-wider text-[10px]", kind_text(event.kind)]}>
              {event.kind}
            </span>
            <span class="ml-2 opacity-65">[{event.source}]</span>
            <span class="ml-2">{event.summary}</span>

            <details :if={event.detail not in [nil, %{}]} class="mt-1 ml-1">
              <summary class="text-[10px] opacity-55 cursor-pointer">detail</summary>
              <pre class="mt-1 text-[11px] opacity-75 whitespace-pre-wrap">{inspect(event.detail, pretty: true, limit: :infinity)}</pre>
            </details>
          </li>
        </ul>
      </main>
    </div>
    """
  end

  defp kind_border(:chat_user_message), do: "border-info"
  defp kind_border(:chat_assistant_reply), do: "border-success"
  defp kind_border(:chat_error), do: "border-error"
  defp kind_border(:lifecycle), do: "border-warning"
  defp kind_border(:pairing), do: "border-secondary"
  defp kind_border(:exec), do: "border-base-content/30"
  defp kind_border(_), do: "border-base-content/20"

  defp kind_text(:chat_user_message), do: "text-info"
  defp kind_text(:chat_assistant_reply), do: "text-success"
  defp kind_text(:chat_error), do: "text-error"
  defp kind_text(:lifecycle), do: "text-warning"
  defp kind_text(:pairing), do: "text-secondary"
  defp kind_text(_), do: "opacity-65"

  defp format_at(%DateTime{} = at) do
    Calendar.strftime(at, "%H:%M:%S")
  end

  defp format_at(_), do: "?"
end
