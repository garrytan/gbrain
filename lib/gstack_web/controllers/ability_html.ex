defmodule GStackWeb.AbilityHTML do
  use GStackWeb, :html

  embed_templates "ability_html/*"

  attr :required, :list, required: true
  attr :missing, :list, required: true
  attr :has_brain?, :boolean, required: true

  def required_panel(assigns) do
    ~H"""
    <aside class="mt-12 rise rise-2">
      <p class="text-xs tracking-[0.2em] uppercase opacity-60 mb-3">What it needs</p>
      <ul class="flex flex-wrap gap-x-5 gap-y-2 text-sm">
        <li :for={c <- @required} class="flex items-center gap-1.5">
          <span class="ornament text-xs opacity-60">{c.ornament}</span>
          <span>{c.title}</span>
          <span
            :if={@has_brain? and c in @missing}
            class="text-xs opacity-50 italic"
          >
            — not yet
          </span>
        </li>
      </ul>
    </aside>
    """
  end

  attr :required, :list, required: true

  @doc """
  The pre-signup "here's how launch works" stepper. Replaces the
  one-click illusion of "Give this to me" with an honest preview of the
  three-step flow: connect accounts → pick a brain tier → checkout.
  """
  def launch_flow(assigns) do
    assigns = assign(assigns, :provider_groups, group_by_provider(assigns.required))

    ~H"""
    <section class="mt-10 rise rise-2">
      <p class="text-xs tracking-[0.2em] uppercase opacity-60 mb-6">
        Here's how setup works
      </p>
      <ol class="space-y-6">
        <li :if={@required != []} class="flex items-start gap-5">
          <span class="display-italic text-3xl text-primary leading-none pt-0.5 w-6 shrink-0">
            1
          </span>
          <div class="flex-1">
            <p class="display text-lg leading-snug">Connect what it reads from</p>
            <ul class="mt-1 space-y-0.5 text-sm text-base-content/60">
              <li :for={{provider, line} <- @provider_groups}>
                <span class="text-base-content/80">{provider}</span> — {line}
              </li>
            </ul>
          </div>
        </li>
        <li class="flex items-start gap-5">
          <span class="display-italic text-3xl text-primary leading-none pt-0.5 w-6 shrink-0">
            {if @required == [], do: "1", else: "2"}
          </span>
          <div class="flex-1">
            <p class="display text-lg leading-snug">Pick a brain</p>
            <p class="mt-1 text-sm text-base-content/60">
              Starts at $169/mo. Pause or cancel any time.
            </p>
          </div>
        </li>
        <li class="flex items-start gap-5">
          <span class="display-italic text-3xl text-primary leading-none pt-0.5 w-6 shrink-0">
            {if @required == [], do: "2", else: "3"}
          </span>
          <div class="flex-1">
            <p class="display text-lg leading-snug">Check out</p>
            <p class="mt-1 text-sm text-base-content/60">
              Your brain spins up the moment payment clears — about a minute.
            </p>
          </div>
        </li>
      </ol>
    </section>
    """
  end

  defp group_by_provider(channels) do
    channels
    |> Enum.group_by(& &1.provider)
    |> Enum.map(fn {provider, chans} -> {provider_label(provider), provider_line(provider, chans)} end)
    |> Enum.sort_by(&elem(&1, 0))
  end

  defp provider_label(:google), do: "Google"
  defp provider_label(:slack), do: "Slack"
  defp provider_label(:anthropic), do: "Claude Desktop"
  defp provider_label(:local), do: "Your files"

  defp provider_line(:local, chans),
    do: "drop in #{titles(chans)} from your own machine."

  defp provider_line(:slack, _chans),
    do: "read-only, only channels you add the app to."

  defp provider_line(_, chans),
    do: "#{titles(chans)}, read-only."

  defp titles(chans), do: Enum.map_join(chans, ", ", & &1.title)

  attr :ability, :map, required: true
  attr :has_brain?, :boolean, required: true
  attr :ready?, :boolean, required: true
  attr :missing, :list, required: true
  attr :required, :list, default: []

  def primary_cta(%{has_brain?: false} = assigns) do
    assigns = assign(assigns, :next_step_caption, next_step_caption(assigns.required))

    ~H"""
    <div>
      <.link
        navigate={~p"/abilities/#{@ability.id}/setup"}
        class="btn btn-primary rounded-full h-12 px-7"
      >
        Start setup <span class="display-italic ml-1">→</span>
      </.link>
      <p class="mt-4 text-sm text-base-content/60">{@next_step_caption}</p>
    </div>
    """
  end

  def primary_cta(%{ready?: true} = assigns) do
    ~H"""
    <form action={~p"/abilities/#{@ability.id}/install"} method="post">
      <input
        type="hidden"
        name="_csrf_token"
        value={Phoenix.Controller.get_csrf_token()}
      />
      <button type="submit" class="btn btn-primary rounded-full h-12 px-7">
        Turn it on
      </button>
    </form>
    """
  end

  def primary_cta(assigns) do
    ~H"""
    <div class="flex flex-wrap gap-3">
      <.link
        :for={c <- @missing}
        navigate={~p"/channels/#{c.id}"}
        class="btn btn-primary rounded-full h-12 px-7"
      >
        Connect {c.title}
      </.link>
    </div>
    """
  end

  defp next_step_caption([]), do: "Next: pick a brain tier."

  defp next_step_caption(required) do
    providers = required |> Enum.map(& &1.provider) |> Enum.uniq()

    cond do
      providers == [:local] ->
        "Next: point your brain at some notes and files."

      :local in providers ->
        oauth = providers |> Enum.reject(&(&1 == :local)) |> Enum.map(&provider_label/1)
        "Next: sign in to #{join_humanly(oauth)}, then add your files."

      true ->
        labels = Enum.map(providers, &provider_label/1)
        "Next: sign in to #{join_humanly(labels)}."
    end
  end

  defp join_humanly([a]), do: a
  defp join_humanly([a, b]), do: "#{a} and #{b}"

  defp join_humanly(list),
    do: Enum.join(Enum.drop(list, -1), ", ") <> ", and " <> List.last(list)
end
