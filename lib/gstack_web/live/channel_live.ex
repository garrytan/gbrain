defmodule GStackWeb.ChannelLive do
  @moduledoc """
  A single channel's connect page. Designed to feel like an OAuth launch,
  not a config screen — most of what this app does is get tokens for people
  who don't want to deal with CLIs or multi-step setups.

    * One sentence of value.
    * One sentence of trust (read-only, disconnect any time).
    * One button.

  Phase 2 swaps the button for a real OAuth launch. The UX stays identical.
  """

  use GStackWeb, :live_view

  alias GStack.{Channels, Tenants}

  @impl true
  def mount(%{"id" => id}, _session, socket) do
    with tenant when not is_nil(tenant) <- socket.assigns[:current_tenant],
         channel when not is_nil(channel) <- Channels.get(id) do
      {:ok, assign_state(socket, tenant, channel)}
    else
      nil ->
        {:ok,
         redirect(socket, to: if(socket.assigns[:current_tenant], do: ~p"/brain", else: ~p"/"))}
    end
  end

  @impl true
  def handle_event("connect", _params, socket) do
    case Tenants.set_channel_connected(socket.assigns.current_tenant, socket.assigns.channel.id) do
      {:ok, _tenant} ->
        {:noreply, redirect(socket, to: ~p"/brain")}

      {:error, _cs} ->
        {:noreply, put_flash(socket, :error, "Couldn't save that. Try again?")}
    end
  end

  def handle_event("disconnect", _params, socket) do
    case Tenants.set_channel_disconnected(
           socket.assigns.current_tenant,
           socket.assigns.channel.id
         ) do
      {:ok, tenant} ->
        {:noreply, assign_state(socket, tenant, socket.assigns.channel)}

      {:error, _cs} ->
        {:noreply, put_flash(socket, :error, "Couldn't save that. Try again?")}
    end
  end

  defp assign_state(socket, tenant, channel) do
    connected = tenant.connected_channels || %{}

    socket
    |> assign(:current_tenant, tenant)
    |> assign(:channel, channel)
    |> assign(:connected?, Channels.connected?(connected, channel.id))
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <header class="max-w-5xl mx-auto w-full px-6 pt-8">
        <.link navigate={~p"/brain"} class="text-sm opacity-60 hover:opacity-100">
          ← Back
        </.link>
      </header>

      <main class="flex-1 flex items-center justify-center px-6">
        <div class="w-full max-w-lg rise rise-1">
          <%= if @connected? do %>
            <h1 class="display text-4xl md:text-5xl leading-tight">
              {@channel.title} is <span class="display-italic">listening.</span>
            </h1>
            <p class="mt-6 text-base-content/70">
              Your brain will quietly keep up from here. Nothing else to do.
            </p>
            <div class="mt-10 flex items-center gap-6">
              <.link
                navigate={~p"/brain"}
                class="btn btn-primary rounded-full h-12 px-7"
              >
                Back to your brain
              </.link>
              <button
                phx-click="disconnect"
                data-confirm={"Disconnect " <> @channel.title <> "?"}
                class="text-sm opacity-60 hover:opacity-100"
              >
                Disconnect
              </button>
            </div>
          <% else %>
            <h1 class="display text-4xl md:text-5xl leading-tight">
              Connect {@channel.title}<span class="display-italic">.</span>
            </h1>
            <p class="mt-6 text-base-content/70">
              {@channel.tagline}
            </p>
            <p class="mt-3 text-sm text-base-content/60">
              Read-only access. Disconnect any time.
            </p>
            <button
              phx-click="connect"
              class="btn btn-primary rounded-full h-12 px-7 mt-10"
            >
              Connect {@channel.title}
            </button>

            <aside class="mt-12 border-t border-base-300/60 pt-6 text-sm text-base-content/70 space-y-3">
              <p class="text-xs tracking-[0.2em] uppercase opacity-60">
                What this means for your data
              </p>
              <p class="text-base-content/80">{@channel.scope_summary}</p>
              <p class="leading-relaxed">{@channel.privacy_note}</p>
              <p class="text-xs">
                <.link
                  navigate={~p"/privacy"}
                  class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content"
                >
                  The whole story on how we handle your data →
                </.link>
              </p>
            </aside>
          <% end %>
        </div>
      </main>
    </div>
    """
  end
end
