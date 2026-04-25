defmodule GStackWeb.AbilityHTML do
  use GStackWeb, :html

  embed_templates "ability_html/*"

  attr :required, :list, required: true

  @doc """
  The pre-signup "here's how launch works" stepper. Honest preview of
  the three-step flow: connect accounts → pick a plan → checkout.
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
            <p class="display text-lg leading-snug">Pick a plan</p>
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
    |> Enum.map(fn {provider, chans} ->
      {provider_label(provider), provider_line(provider, chans)}
    end)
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
end
