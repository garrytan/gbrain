defmodule GBrainWeb.Workspace.MemoryLive do
  @moduledoc """
  Index page listing every Brain (Memory) the current user can access
  across their orgs. V1 is read-only — \"+ New Brain\" lands once the
  Stripe checkout flow is wired through `Memories.enqueue_provision`.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Memories, Orgs}
  import GBrainWeb.Workspace.UI
  import GBrainWeb.HarnessComponents, only: [status_pill: 1]

  @impl true
  def mount(_params, _session, socket) do
    user = socket.assigns[:current_user]

    if is_nil(user) do
      {:ok, socket |> put_flash(:error, "Sign in to view your brains.") |> redirect(to: "/")}
    else
      orgs = Orgs.list_for_user(user)
      memories = Enum.flat_map(orgs, &Memories.list_for_org/1)
      memory_health = build_memory_health(memories)

      if connected?(socket) do
        Enum.each(memories, fn m ->
          if m.machine_id do
            Phoenix.PubSub.subscribe(GBrain.PubSub, GBrain.Machines.health_topic(m.machine_id))
          end
        end)
      end

      {:ok,
       socket
       |> assign(:page_title, "Brains")
       |> assign(:memories, memories)
       |> assign(:memory_health, memory_health)
       |> assign(:orgs_by_id, Map.new(orgs, &{&1.id, &1}))}
    end
  end

  @impl true
  def handle_info({:health_change, derived}, socket) do
    # We don't get the memory_id directly in the message — look it up
    # by matching against currently-known memories. With future runtimes
    # the topic name disambiguates, but for now there's only one
    # memory_health:* channel set.
    {:noreply,
     update(socket, :memory_health, fn map ->
       # Replace status for any memory whose health row matches this
       # derivation's id. Simplest path: re-fetch all from DB.
       Map.new(socket.assigns.memories, fn m ->
         {m.id, fetch_health(m, fallback: Map.get(map, m.id), fresh: derived)}
       end)
     end)}
  end

  defp build_memory_health(memories) do
    Map.new(memories, fn m -> {m.id, fetch_health(m)} end)
  end

  defp fetch_health(memory, opts \\ []) do
    case Memories.current_machine(memory) do
      nil ->
        Keyword.get(opts, :fallback) || %{status: :unknown, reason: nil}

      machine ->
        case Memories.get_health(machine) do
          nil -> %{status: :unknown, reason: nil}
          h -> %{status: h.status, reason: h.reason}
        end
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <main class="max-w-5xl mx-auto px-6 py-8">
      <.page_header eyebrow="Workspace" title="Brains">
        <:subtitle>
          A brain is a hosted gbrain you can plug agents into over MCP.
          Each one comes with markdown notes, hybrid search, and your
          own MCP endpoint.
        </:subtitle>
      </.page_header>

      <ul
        :if={@memories != []}
        class="mt-8 divide-y divide-base-content/10 border border-base-content/10 rounded"
      >
        <li :for={memory <- @memories} class="">
          <.link
            navigate={~p"/workspace/brains/#{memory.id}/notes"}
            class="flex items-center justify-between px-5 py-4 hover:bg-base-content/5"
          >
            <div>
              <div class="text-sm font-medium">{memory.name}</div>
              <div class="text-xs opacity-60 mt-1">
                {@orgs_by_id[memory.org_id].name}
              </div>
            </div>
            <.status_pill status={(@memory_health[memory.id] || %{status: :unknown}).status} />
          </.link>
        </li>
      </ul>

      <div :if={@memories == []} class="mt-8 text-base-content/65">
        You don't have any brains yet.
      </div>
    </main>
    """
  end
end
