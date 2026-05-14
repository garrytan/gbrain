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
      memory_status = Map.new(memories, fn m -> {m.id, Memories.derive_status(m)} end)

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
       |> assign(:memory_status, memory_status)
       |> assign(:orgs_by_id, Map.new(orgs, &{&1.id, &1}))}
    end
  end

  @impl true
  def handle_info({:health_change, _derived}, socket) do
    # Re-derive every brain's status on any change. Tens of brains is
    # the expected ceiling and the broadcast payload doesn't carry
    # memory_id — refresh-everything is correct + simple.
    memory_status =
      Map.new(socket.assigns.memories, fn m -> {m.id, Memories.derive_status(m)} end)

    {:noreply, assign(socket, :memory_status, memory_status)}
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
            navigate={~p"/workspace/brains/#{memory.id}/pages"}
            class="flex items-center justify-between px-5 py-4 hover:bg-base-content/5"
          >
            <div>
              <div class="text-sm font-medium">{memory.name}</div>
              <div class="text-xs opacity-60 mt-1">
                {@orgs_by_id[memory.org_id].name}
              </div>
            </div>
            <.status_pill status={@memory_status[memory.id] || :no_machine} />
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
