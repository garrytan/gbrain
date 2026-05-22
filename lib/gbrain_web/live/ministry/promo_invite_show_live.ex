defmodule GBrainWeb.Ministry.PromoInviteShowLive do
  @moduledoc """
  Detail page for a single promo link at `/ministry/gratis/:id`.
  Shows the URL the recipient was sent, mint metadata, and redemption
  status. Read-only: revocation is out of scope until we hit a real
  need to invalidate an outstanding URL.
  """

  use GBrainWeb, :live_view

  alias GBrain.Promos

  import GBrainWeb.MinistryChrome, only: [chrome: 1]

  @impl true
  def mount(%{"id" => id}, _session, socket) do
    case Integer.parse(id) do
      {n, ""} ->
        case Promos.get(n) do
          nil ->
            {:ok,
             socket
             |> put_flash(:error, "That invite doesn't exist.")
             |> push_navigate(to: ~p"/ministry/gratis")}

          link ->
            link = GBrain.Repo.preload(link, :redeemed_by)
            host = GBrainWeb.Endpoint.url() |> String.trim_trailing("/")

            {:ok,
             socket
             |> assign(:page_title, "ministry · invite ##{link.id}")
             |> assign(:link, link)
             |> assign(:url, "#{host}/gratis/#{link.token}")}
        end

      _ ->
        {:ok,
         socket
         |> put_flash(:error, "That invite doesn't exist.")
         |> push_navigate(to: ~p"/ministry/gratis")}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:gratis}
      page_title={"invite ##{@link.id}"}
      page_subtitle={@link.label || "(no label)"}
    >
      <:actions>
        <.link
          navigate={~p"/ministry/gratis"}
          class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors min-h-[44px] px-2 flex items-center"
        >
          ← back to gratis
        </.link>
      </:actions>

      <div class="px-4 sm:px-8 py-6 sm:py-8 space-y-8">
        <section aria-labelledby="url-heading" class="space-y-2">
          <h2
            id="url-heading"
            class="text-sm uppercase tracking-[0.18em] text-base-content/55"
          >
            redemption URL
          </h2>
          <p class="text-sm font-mono break-all bg-base-200/40 border border-base-content/10 rounded px-3 py-2">
            {@url}
          </p>
          <p class="text-sm text-base-content/55">
            Single-use. Once redeemed, the URL routes the original
            recipient to the harness they got.
          </p>
        </section>

        <section aria-labelledby="meta-heading" class="space-y-3">
          <h2
            id="meta-heading"
            class="text-sm uppercase tracking-[0.18em] text-base-content/55"
          >
            details
          </h2>
          <dl class="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3 text-sm">
            <div>
              <dt class="text-base-content/55">plan</dt>
              <dd class="font-mono">{@link.plan_id}</dd>
            </div>
            <div>
              <dt class="text-base-content/55">trial</dt>
              <dd class="tabular-nums">{@link.trial_days} days</dd>
            </div>
            <div>
              <dt class="text-base-content/55">minted</dt>
              <dd class="tabular-nums">{format_at(@link.inserted_at)}</dd>
            </div>
            <div>
              <dt class="text-base-content/55">label</dt>
              <dd>{@link.label || "—"}</dd>
            </div>
          </dl>
        </section>

        <section aria-labelledby="status-heading" class="space-y-2">
          <h2
            id="status-heading"
            class="text-sm uppercase tracking-[0.18em] text-base-content/55"
          >
            status
          </h2>
          <.status_block link={@link} />
        </section>
      </div>
    </.chrome>
    """
  end

  attr :link, :any, required: true

  defp status_block(%{link: %{redeemed_at: %DateTime{}}} = assigns) do
    ~H"""
    <div class="text-sm space-y-1">
      <p class="text-success">
        Redeemed {format_at(@link.redeemed_at)}.
      </p>
      <p :if={@link.redeemed_by} class="text-base-content/70">
        by <code class="text-xs">{@link.redeemed_by.email}</code>
      </p>
    </div>
    """
  end

  defp status_block(assigns) do
    ~H"""
    <div class="text-sm space-y-1">
      <p class="text-base-content/70">Outstanding. Not yet redeemed.</p>
    </div>
    """
  end

  defp format_at(%DateTime{} = dt), do: Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")
  defp format_at(_), do: "—"
end
