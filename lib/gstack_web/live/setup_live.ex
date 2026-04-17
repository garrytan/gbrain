defmodule GStackWeb.SetupLive do
  @moduledoc """
  Multi-step setup flow for an ability.

  Lives at `/abilities/:slug/setup`. Walks the user through:
    1. Connect required services (first OAuth doubles as account creation)
    2. Pick a brain tier
    3. Checkout via Stripe

  Pre-payment — no tenant exists yet. The user and their OAuth identities
  live in the database; connected providers are read from there.
  """

  use GStackWeb, :live_view

  alias GStack.{Abilities, Accounts, Brains, Channels}

  @impl true
  def mount(%{"slug" => slug}, session, socket) do
    case Abilities.get(slug) do
      nil ->
        {:ok,
         socket
         |> put_flash(:error, "Not found.")
         |> redirect(to: ~p"/")}

      ability ->
        user_id = session["user_id"]
        user = user_id && Accounts.get_user(user_id)

        required =
          ability.required_channels
          |> Enum.map(&Channels.get/1)
          |> Enum.reject(&is_nil/1)

        provider_groups = group_by_provider(required)

        connected =
          if user, do: Accounts.connected_providers(user.id), else: MapSet.new()

        all_connected? = all_providers_connected?(provider_groups, connected)

        steps = build_steps(ability, provider_groups, connected)
        brains = Brains.all()

        {:ok,
         socket
         |> assign(:ability, ability)
         |> assign(:required, required)
         |> assign(:steps, steps)
         |> assign(:user, user)
         |> assign(:brains, brains)
         |> assign(:all_connected?, all_connected?)
         |> assign(:selected_brain, nil)
         |> assign(:page_title, "Set up #{ability.title}")}
    end
  end

  @impl true
  def handle_event("select_brain", %{"brain" => brain_id}, socket) do
    brain = Brains.get(brain_id)
    {:noreply, assign(socket, :selected_brain, brain)}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <header class="max-w-3xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
        <.link
          navigate={~p"/abilities/#{@ability.id}"}
          class="text-sm opacity-60 hover:opacity-100 transition-opacity"
        >
          ← Back
        </.link>
        <span :if={@user} class="text-sm text-base-content/50">
          {@user.email}
        </span>
      </header>

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <div class="rise rise-1">
          <p class="text-xs tracking-[0.2em] uppercase opacity-60 mb-3">
            Setting up
          </p>
          <hgroup>
            <h1 class="display text-3xl md:text-4xl leading-[1.08] tracking-tight">
              {@ability.title}<span class="display-italic">.</span>
            </h1>
            <p class="mt-2 text-base text-base-content/60">
              {@ability.tagline}
            </p>
          </hgroup>
        </div>

        <ol class="mt-12 space-y-8 rise rise-2">
          <.step :for={step <- @steps} {step} />
        </ol>

        <.brain_picker
          :if={@all_connected?}
          brains={@brains}
          selected={@selected_brain}
          ability={@ability}
        />
      </main>
    </div>
    """
  end

  # ── Step component ────────────────────────────────────────────────

  attr :number, :integer, required: true
  attr :title, :string, required: true
  attr :description, :string, required: true
  attr :href, :string, default: nil
  attr :cta, :string, default: nil
  attr :status, :atom, required: true

  defp step(assigns) do
    ~H"""
    <li class="flex items-start gap-5">
      <span class={[
        "text-3xl leading-none pt-0.5 w-6 shrink-0",
        step_number_class(@status)
      ]}>
        <%= if @status == :done do %>
          <span class="text-accent">✓</span>
        <% else %>
          <span class="display-italic">{@number}</span>
        <% end %>
      </span>
      <div class="flex-1">
        <p class={["display text-lg leading-snug", step_title_class(@status)]}>
          {@title}
        </p>
        <p class={["mt-1 text-sm", step_desc_class(@status)]}>
          {@description}
        </p>
        <.link
          :if={@href && @status == :active}
          href={@href}
          class="btn btn-primary rounded-full h-11 px-6 mt-4"
        >
          {@cta}
        </.link>
        <span
          :if={@status == :done && @cta}
          class="inline-block mt-2 text-sm text-accent/70"
        >
          Connected
        </span>
      </div>
    </li>
    """
  end

  # ── Brain picker ──────────────────────────────────────────────────

  attr :brains, :list, required: true
  attr :selected, :any, required: true
  attr :ability, :map, required: true

  defp brain_picker(assigns) do
    ~H"""
    <section class="mt-12 rise rise-3">
      <p class="text-xs tracking-[0.2em] uppercase opacity-60 mb-6">
        Pick a brain
      </p>
      <div class="grid gap-4 md:grid-cols-2">
        <button
          :for={brain <- @brains}
          phx-click="select_brain"
          phx-value-brain={brain.id}
          class={[
            "text-left p-5 rounded-xl border-2 transition-all",
            if(@selected && @selected.id == brain.id,
              do: "border-primary bg-primary/5",
              else: "border-base-300/60 hover:border-base-content/30"
            )
          ]}
        >
          <p class="display text-xl">{brain.title}</p>
          <p class="text-sm text-base-content/60 mt-1">{brain.tagline}</p>
          <div class="flex items-baseline gap-1 mt-3">
            <span class="display text-2xl">${brain.price_dollars}</span>
            <span class="text-sm text-base-content/50">/mo</span>
          </div>
          <div class="mt-2 flex gap-3 text-xs text-base-content/50">
            <span>{brain.machine_ram_gb} GB RAM</span>
            <span>·</span>
            <span>{format_tokens(brain.claude_tokens_monthly)} Claude tokens</span>
          </div>
        </button>
      </div>

      <form
        :if={@selected}
        action={~p"/checkout"}
        method="post"
        class="mt-6 rise rise-1"
      >
        <input type="hidden" name="_csrf_token" value={Phoenix.Controller.get_csrf_token()} />
        <input type="hidden" name="brain" value={@selected.id} />
        <input type="hidden" name="ability" value={@ability.id} />
        <button type="submit" class="btn btn-primary rounded-full h-12 px-7">
          Check out <span class="display-italic ml-1">→</span>
        </button>
        <p class="mt-3 text-sm text-base-content/50">
          ${@selected.price_dollars}/mo · Cancel or pause any time.
        </p>
      </form>
    </section>
    """
  end

  defp format_tokens(n) when n >= 1_000_000, do: "#{div(n, 1_000_000)}M"
  defp format_tokens(n) when n >= 1_000, do: "#{div(n, 1_000)}K"
  defp format_tokens(n), do: Integer.to_string(n)

  # ── Step styling helpers ──────────────────────────────────────────

  defp step_number_class(:done), do: "text-accent"
  defp step_number_class(:active), do: "text-primary"
  defp step_number_class(:pending), do: "text-base-content/30"

  defp step_title_class(:done), do: "line-through opacity-60"
  defp step_title_class(:active), do: ""
  defp step_title_class(:pending), do: "opacity-40"

  defp step_desc_class(:done), do: "text-base-content/40"
  defp step_desc_class(:active), do: "text-base-content/60"
  defp step_desc_class(:pending), do: "text-base-content/30"

  # ── Step construction ─────────────────────────────────────────────

  defp build_steps(ability, provider_groups, connected_providers) do
    connect_steps =
      Enum.map(provider_groups, fn {provider, channels} ->
        channel_names = Enum.map_join(channels, ", ", & &1.title)
        provider_key = provider_key(provider)

        %{
          title: "Sign in to #{provider}",
          description: "Connects #{channel_names}. Read-only — disconnect any time.",
          cta: "Sign in to #{provider}",
          href: oauth_href(provider_key, ability.id),
          done?: MapSet.member?(connected_providers, provider_key)
        }
      end)

    brain_step = %{
      title: "Pick a brain",
      description: "Choose a tier below.",
      cta: nil,
      href: nil,
      done?: false
    }

    checkout_step = %{
      title: "Check out",
      description: "Your brain spins up the moment payment clears — about a minute.",
      cta: nil,
      href: nil,
      done?: false
    }

    all_steps = connect_steps ++ [brain_step, checkout_step]
    assign_statuses(all_steps)
  end

  defp assign_statuses(steps) do
    {numbered, _active_found} =
      Enum.map_reduce(steps, false, fn step, active_found ->
        status =
          cond do
            step.done? -> :done
            not active_found -> :active
            true -> :pending
          end

        active_found = active_found or status == :active

        {Map.merge(step, %{status: status, number: 0}), active_found}
      end)

    numbered
    |> Enum.with_index(1)
    |> Enum.map(fn {step, i} -> %{step | number: i} end)
  end

  defp all_providers_connected?(provider_groups, connected) do
    provider_groups
    |> Enum.all?(fn {provider, _} -> MapSet.member?(connected, provider_key(provider)) end)
  end

  # ── Session reading ───────────────────────────────────────────────

  # ── Provider helpers ──────────────────────────────────────────────

  defp group_by_provider(channels) do
    channels
    |> Enum.group_by(& &1.provider)
    |> Enum.map(fn {provider, chans} -> {provider_label(provider), chans} end)
    |> Enum.sort_by(&elem(&1, 0))
  end

  defp provider_label(:google), do: "Google"
  defp provider_label(:slack), do: "Slack"
  defp provider_label(:anthropic), do: "Claude Desktop"
  defp provider_label(:local), do: "Your files"

  defp provider_key("Google"), do: :google
  defp provider_key("Slack"), do: :slack
  defp provider_key("Claude Desktop"), do: :anthropic
  defp provider_key("Your files"), do: :local

  defp oauth_href(:google, ability_id), do: ~p"/auth/google?ability=#{ability_id}"
  defp oauth_href(_provider, _ability_id), do: nil
end
