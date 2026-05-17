defmodule GBrainWeb.Admin.IndexLive do
  @moduledoc """
  Operator-facing index for the `/admin` section. One entry per
  admin surface with a live count next to each so the dashboard
  itself tells you what's going on without making you click in.

  Terminal-flavored (font-mono, no chrome). Matches the existing
  admin pages, not the editorial workspace style.
  """

  use GBrainWeb, :live_view

  import Ecto.Query

  alias GBrain.{Accounts, Customers, Harnesses, Inference, Orgs, Repo, Waitlist}
  alias GBrain.Harnesses.Harness
  alias GBrain.Promos.PromoLink

  @impl true
  def mount(_params, _session, socket) do
    counts = load_counts()

    inference_24h_cents = Inference.Reports.hot(twenty_four_hours_ago()) |> sum_cost()

    activations = Harnesses.new_per_week(12)
    revenue = Harnesses.new_mrr_per_week(12)

    {:ok,
     socket
     |> assign(:page_title, "admin")
     |> assign(:counts, counts)
     |> assign(:inference_24h_cents, inference_24h_cents)
     |> assign(:activations, activations)
     |> assign(:revenue, revenue)
     |> assign(:activation_growth_pct, week_over_week_growth(activations, & &1.count))
     |> assign(:revenue_growth_pct, week_over_week_growth(revenue, & &1.cents))}
  end

  defp week_over_week_growth(buckets, getter) do
    case Enum.reverse(buckets) do
      [latest, prev | _] ->
        l = getter.(latest)
        p = getter.(prev)

        cond do
          p == 0 and l == 0 -> 0.0
          p == 0 -> 100.0
          true -> (l - p) / p * 100
        end

      _ ->
        0.0
    end
  end

  defp twenty_four_hours_ago, do: DateTime.add(DateTime.utc_now(), -86_400, :second)

  defp sum_cost(rows), do: Enum.reduce(rows, 0, fn r, acc -> acc + r.cost_cents end)

  defp load_counts do
    %{
      harnesses: Repo.aggregate(Harness, :count, :id),
      users: Repo.aggregate(Accounts.User, :count, :id),
      orgs: Repo.aggregate(Orgs.Org, :count, :id),
      byok_keys: Customers.count_with_byok(),
      promos_total: Repo.aggregate(PromoLink, :count, :id),
      promos_unredeemed:
        Repo.aggregate(
          from(p in PromoLink, where: is_nil(p.redeemed_by_user_id)),
          :count,
          :id
        ),
      waitlist_pending: Waitlist.list_by_status(:pending) |> length()
    }
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh bg-base-100 text-base-content font-mono">
      <header class="border-b border-base-content/15 px-6 py-4">
        <h1 class="text-lg">admin</h1>
        <p class="text-xs opacity-55 mt-1">
          operator surface · {Map.get(@counts, :users)} users · {Map.get(@counts, :orgs)} orgs
        </p>
      </header>

      <main id="main-content" class="p-6 space-y-12">
        <section class="grid gap-8 md:grid-cols-2 max-w-4xl">
          <.wow_chart
            title="new harnesses / week"
            series={for b <- @activations, do: {format_week(b.week_start), b.count}}
            growth_pct={@activation_growth_pct}
            current_label={"#{(List.last(@activations) || %{count: 0}).count} this week"}
          />
          <.wow_chart
            title="new MRR / week"
            series={for b <- @revenue, do: {format_week(b.week_start), b.cents}}
            growth_pct={@revenue_growth_pct}
            current_label={"$#{cents_to_dollars((List.last(@revenue) || %{cents: 0}).cents)} this week"}
          />
        </section>

        <ul class="text-sm divide-y divide-base-content/10 max-w-3xl">
          <.entry
            href={~p"/admin/harnesses"}
            label="harnesses"
            stat={"#{@counts.harnesses} total"}
            description="every brain in the system, with status + activity link"
          />
          <.entry
            href={~p"/admin/inference"}
            label="inference"
            stat={"$#{cents_to_dollars(@inference_24h_cents)} in last 24h"}
            description="upstream token spend per consumer, hot list, shutoff state"
          />
          <.entry
            href={~p"/admin/fleet"}
            label="fleet"
            stat="machine health snapshot"
            description="machine-level health across the fleet, regardless of harness"
          />
          <.entry
            href={~p"/admin/invites"}
            label="invites"
            stat={"#{@counts.promos_unredeemed} unredeemed / #{@counts.promos_total} total"}
            description="bulk-mint gratis promo links + send emails"
          />
          <.entry
            href={~p"/admin/waitlist"}
            label="waitlist"
            stat={"#{@counts.waitlist_pending} pending"}
            description="approve / decline signups when the waitlist gate is on"
          />
        </ul>

        <p class="mt-12 text-[10px] uppercase tracking-wider opacity-40">
          {@counts.byok_keys} BYOK keys on file · {DateTime.utc_now()
          |> Calendar.strftime("%Y-%m-%d %H:%M UTC")}
        </p>
      </main>
    </div>
    """
  end

  attr :href, :string, required: true
  attr :label, :string, required: true
  attr :stat, :string, required: true
  attr :description, :string, required: true

  defp entry(assigns) do
    ~H"""
    <li>
      <.link
        navigate={@href}
        class="flex items-baseline gap-6 py-3 hover:bg-base-content/5 transition-colors"
      >
        <span class="w-28 shrink-0 opacity-80">{@label}</span>
        <span class="flex-1 opacity-55 text-xs">{@description}</span>
        <span class="text-xs opacity-70">{@stat}</span>
        <span class="opacity-40">→</span>
      </.link>
    </li>
    """
  end

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  defp format_week(%Date{} = d), do: Calendar.strftime(d, "%b %-d")

  # ── WoW bar chart ─────────────────────────────────────────────────
  # Pure inline SVG. No external libs, no JS. Each bar's height is
  # proportional to the max value in the series; zero-value buckets
  # still render a tiny baseline tick so the user can tell "0" apart
  # from "no data."
  attr :title, :string, required: true
  attr :series, :list, required: true, doc: "list of {label, value} tuples"
  attr :growth_pct, :float, required: true
  attr :current_label, :string, required: true

  defp wow_chart(assigns) do
    values = Enum.map(assigns.series, fn {_, v} -> v end)
    max_v = Enum.max([1 | values])
    n = max(length(values), 1)
    bar_w = 36
    gap = 6
    chart_w = n * (bar_w + gap) - gap
    chart_h = 80

    assigns =
      assigns
      |> assign(:max_v, max_v)
      |> assign(:bar_w, bar_w)
      |> assign(:gap, gap)
      |> assign(:chart_w, chart_w)
      |> assign(:chart_h, chart_h)

    ~H"""
    <div>
      <div class="flex items-baseline justify-between gap-4">
        <h2 class="text-xs uppercase tracking-wider opacity-55">{@title}</h2>
        <span class={[
          "text-xs",
          if(@growth_pct >= 0, do: "text-success", else: "text-error")
        ]}>
          {growth_sign(@growth_pct)}{Float.round(@growth_pct, 1)}% WoW
        </span>
      </div>
      <p class="text-xs opacity-70 mt-1">{@current_label}</p>

      <svg
        viewBox={"0 0 #{@chart_w} #{@chart_h + 14}"}
        class="mt-3 w-full"
        preserveAspectRatio="xMinYMid meet"
        role="img"
        aria-label={@title}
      >
        <%= for {{label, value}, i} <- Enum.with_index(@series) do %>
          <% bar_height = max(1, round(value / @max_v * @chart_h)) %>
          <% x = i * (@bar_w + @gap) %>
          <% y = @chart_h - bar_height %>
          <rect
            x={x}
            y={y}
            width={@bar_w}
            height={bar_height}
            fill="currentColor"
            opacity={if i == length(@series) - 1, do: "0.9", else: "0.4"}
          />
          <text
            x={x + @bar_w / 2}
            y={@chart_h + 12}
            text-anchor="middle"
            font-size="8"
            fill="currentColor"
            opacity="0.55"
            font-family="ui-monospace, SFMono-Regular, Menlo, monospace"
          >
            {label}
          </text>
        <% end %>
      </svg>
    </div>
    """
  end

  defp growth_sign(pct) when pct >= 0, do: "+"
  defp growth_sign(_), do: ""
end
