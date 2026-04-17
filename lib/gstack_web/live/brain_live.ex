defmodule GStackWeb.BrainLive do
  @moduledoc """
  The one page a user lives on between "named it" and "using it."

  Principles:
    * One decision on the screen at a time.
    * While the brain is provisioning, connecting channels is the productive
      thing to do — we don't make the user wait on a breathing animation.
    * Every primary call-to-action is either "Connect X" (grant a token) or
      "Try X" (unlock an ability). Never both at once.
    * The brain's readiness is a small chip, never a splash.
  """

  use GStackWeb, :live_view

  alias GStack.{Abilities, Channels, Tenants}

  # Priority order for "what channel should we ask for next?" The first
  # unconnected channel in this list is the one we pitch.
  @channel_priority [:gmail, :calendar, :slack, :files, :claude_desktop]

  @impl true
  def mount(_params, _session, socket) do
    case socket.assigns[:current_tenant] do
      nil ->
        {:ok, redirect(socket, to: ~p"/")}

      tenant ->
        if connected?(socket) do
          Phoenix.PubSub.subscribe(GStack.PubSub, "tenant:#{tenant.id}")
        end

        {:ok, load(socket, tenant)}
    end
  end

  @impl true
  def handle_info(:ready, socket) do
    tenant = Tenants.get!(socket.assigns.current_tenant.id)
    {:noreply, load(socket, tenant)}
  end

  defp load(socket, tenant) do
    connected = tenant.connected_channels || %{}
    awake? = tenant.status not in [:pending, :provisioning]

    next_channel =
      Enum.find(@channel_priority, fn id ->
        not Channels.connected?(connected, id)
      end)
      |> case do
        nil -> nil
        id -> Channels.get(id)
      end

    {connected_list, _unconnected} = Channels.split_by_connection(connected)

    pitched =
      socket.assigns[:pitched_ability_id] && Abilities.get(socket.assigns.pitched_ability_id)

    primary_ability = pitched || Abilities.primary_next_step(connected)

    # When an ability is pitched, the "what to connect next" question is
    # scoped to what that ability needs — not the global channel priority.
    # Otherwise we'd tell an ask_anything user to connect Gmail for no
    # reason.
    next_channel_for_hero =
      if pitched do
        pitched
        |> Abilities.missing_channels(connected)
        |> List.first()
        |> case do
          nil -> nil
          id -> Channels.get(id)
        end
      else
        next_channel
      end

    socket
    |> assign(:current_tenant, tenant)
    |> assign(:awake?, awake?)
    |> assign(:connected_channels, connected_list)
    |> assign(:has_connections?, connected_list != [])
    |> assign(:next_channel, next_channel_for_hero)
    |> assign(:primary_ability, primary_ability)
    |> assign(:pitched?, pitched != nil)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <.top_bar tenant={@current_tenant} awake?={@awake?} />

      <main class="flex-1 flex items-center justify-center px-6 py-10">
        <div class="w-full max-w-xl">
          <.hero
            awake?={@awake?}
            next_channel={@next_channel}
            has_connections?={@has_connections?}
            primary_ability={@primary_ability}
            pitched?={@pitched?}
          />
        </div>
      </main>

      <.connections_footer connected={@connected_channels} />
    </div>
    """
  end

  attr :tenant, :map, required: true
  attr :awake?, :boolean, required: true

  defp top_bar(assigns) do
    ~H"""
    <header class="max-w-5xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
      <.link navigate={~p"/"} class="display text-2xl tracking-tight">gbrain</.link>

      <div class="flex items-center gap-5 text-sm">
        <.status_chip awake?={@awake?} />
        <.link
          href={~p"/session"}
          method="delete"
          class="opacity-50 hover:opacity-100 transition-opacity"
        >
          Sign out
        </.link>
      </div>
    </header>
    """
  end

  attr :awake?, :boolean, required: true

  defp status_chip(%{awake?: true} = assigns) do
    ~H"""
    <span class="inline-flex items-center gap-2 text-xs text-base-content/60">
      <span class="w-1.5 h-1.5 rounded-full bg-accent"></span> Ready
    </span>
    """
  end

  defp status_chip(%{awake?: false} = assigns) do
    ~H"""
    <span class="inline-flex items-center gap-2 text-xs text-base-content/60">
      <span class="w-1.5 h-1.5 rounded-full bg-warning breathe"></span> Getting ready
    </span>
    """
  end

  # Hero state machine — one CTA on the screen, picked by what's most useful next.
  attr :awake?, :boolean, required: true
  attr :next_channel, :any, required: true
  attr :has_connections?, :boolean, required: true
  attr :primary_ability, :map, required: true
  attr :pitched?, :boolean, default: false

  # Came in from an ability page: lead with that ability's promise, then send
  # them to the first channel it still needs (or the ability itself if ready).
  defp hero(%{pitched?: true, primary_ability: ability} = assigns) when not is_nil(ability) do
    ~H"""
    <div class="rise rise-1">
      <p class="text-sm text-primary mb-3">What you're unlocking</p>
      <h1 class="display text-4xl md:text-5xl leading-tight">
        {@primary_ability.title}<span class="display-italic">.</span>
      </h1>
      <p class="mt-6 text-base-content/70">
        {@primary_ability.tagline}
      </p>
      <%= if @next_channel do %>
        <p class="mt-8 text-sm text-base-content/60">
          Start by connecting {@next_channel.title} — that's what it reads from.
        </p>
        <.link
          navigate={~p"/channels/#{@next_channel.id}"}
          class="btn btn-primary rounded-full h-12 px-7 mt-4"
        >
          Connect {@next_channel.title}
        </.link>
      <% else %>
        <.link
          navigate={~p"/abilities/#{@primary_ability.id}"}
          class="btn btn-primary rounded-full h-12 px-7 mt-8"
        >
          Turn it on
        </.link>
      <% end %>
    </div>
    """
  end

  # First visit, nothing connected yet — whether waking or awake, pitch a channel.
  defp hero(%{has_connections?: false, next_channel: nil} = assigns), do: ~H""

  defp hero(%{has_connections?: false} = assigns) do
    ~H"""
    <div class="rise rise-1">
      <p class="text-sm text-primary mb-3">Start here</p>
      <h1 class="display text-4xl md:text-5xl leading-tight">
        Connect {@next_channel.title} <span class="display-italic">—</span>
        <br />and your brain <span class="display-italic">keeps notes on everyone you talk to.</span>
      </h1>
      <p class="mt-6 text-base-content/70">
        One click. Read-only. You can disconnect any time.
      </p>
      <.link
        navigate={~p"/channels/#{@next_channel.id}"}
        class="btn btn-primary rounded-full h-12 px-7 mt-8"
      >
        Connect {@next_channel.title}
      </.link>
    </div>
    """
  end

  # They've connected something, brain's still waking — offer the next channel
  # (or a calm "you're all set for now" if they've connected everything).
  defp hero(%{awake?: false, next_channel: nil} = assigns) do
    ~H"""
    <div class="rise rise-1">
      <p class="text-sm text-primary mb-3">Almost there</p>
      <h1 class="display text-4xl md:text-5xl leading-tight">
        You're all set.
      </h1>
      <p class="mt-6 text-base-content/70">
        Your brain is waking up — we'll refresh this page the moment it's ready.
      </p>
    </div>
    """
  end

  defp hero(%{awake?: false} = assigns) do
    ~H"""
    <div class="rise rise-1">
      <p class="text-sm text-primary mb-3">Keep going</p>
      <h1 class="display text-4xl md:text-5xl leading-tight">
        Add {@next_channel.title}
        <span class="display-italic">while your brain wakes up.</span>
      </h1>
      <p class="mt-6 text-base-content/70">
        The more it can see, the more it can do for you. One click — read-only.
      </p>
      <.link
        navigate={~p"/channels/#{@next_channel.id}"}
        class="btn btn-primary rounded-full h-12 px-7 mt-8"
      >
        Connect {@next_channel.title}
      </.link>
    </div>
    """
  end

  # Brain awake, they've got connections — suggest one clear ability.
  defp hero(%{awake?: true} = assigns) do
    ~H"""
    <div class="rise rise-1">
      <p class="text-sm text-primary mb-3">Your brain's ready</p>
      <h1 class="display text-4xl md:text-5xl leading-tight">
        {@primary_ability.title}<span class="display-italic">.</span>
      </h1>
      <p class="mt-6 text-base-content/70">
        {@primary_ability.tagline}
      </p>
      <.link
        navigate={~p"/abilities/#{@primary_ability.id}"}
        class="btn btn-primary rounded-full h-12 px-7 mt-8"
      >
        Show me how
      </.link>
    </div>
    """
  end

  attr :connected, :list, required: true

  defp connections_footer(assigns) do
    ~H"""
    <footer class="max-w-5xl mx-auto w-full px-6 py-6 border-t border-base-300/60">
      <div class="flex items-center justify-between text-sm">
        <div class="flex items-center gap-3 text-base-content/60">
          <%= if @connected == [] do %>
            <span class="italic">No connections yet</span>
          <% else %>
            <span>Connected:</span>
            <span class="flex items-center gap-3">
              <.link
                :for={c <- @connected}
                navigate={~p"/channels/#{c.id}"}
                class="flex items-center gap-1 hover:text-base-content"
                title={"Manage " <> c.title}
              >
                <span class="ornament">{c.ornament}</span>
                <span>{c.title}</span>
              </.link>
            </span>
          <% end %>
        </div>
      </div>
    </footer>
    """
  end
end
