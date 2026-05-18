defmodule GBrainWeb.Admin.IndexLive do
  @moduledoc """
  Operator cockpit landing page. The two flagship charts (weekly
  activations + weekly MRR) anchor the page; a ticker strip across
  the top surfaces the few totals an operator wants to glance at
  every morning.

  Surface navigation lives in the shared sidebar
  (`GBrainWeb.AdminChrome`), not here.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Accounts, Harnesses, Inference, Orgs, Repo, Waitlist}
  alias GBrain.Harnesses.Harness
  alias GBrain.Promos.PromoLink

  import Ecto.Query
  import GBrainWeb.AdminChrome, only: [chrome: 1]

  @impl true
  def mount(_params, _session, socket) do
    now = DateTime.utc_now()
    day_ago = DateTime.add(now, -86_400, :second)
    week_ago = DateTime.add(now, -7 * 86_400, :second)

    counts = load_counts()
    inference_24h_cents = Inference.Reports.hot(day_ago) |> sum_cost()
    inference_7d_cents = Inference.Reports.hot(week_ago) |> sum_cost()

    activations = Harnesses.new_per_week(12)
    revenue = Harnesses.new_mrr_per_week(12)

    {:ok,
     socket
     |> assign(:page_title, "admin")
     |> assign(:now, now)
     |> assign(:counts, counts)
     |> assign(:inference_24h_cents, inference_24h_cents)
     |> assign(:inference_7d_cents, inference_7d_cents)
     |> assign(:activations, activations)
     |> assign(:revenue, revenue)
     |> assign(:activation_growth_pct, week_over_week_growth(activations, & &1.count))
     |> assign(:revenue_growth_pct, week_over_week_growth(revenue, & &1.cents))}
  end

  defp load_counts do
    %{
      harnesses: Repo.aggregate(Harness, :count, :id),
      users: Repo.aggregate(Accounts.User, :count, :id),
      orgs: Repo.aggregate(Orgs.Org, :count, :id),
      customer_keys: Inference.Keys.count_active_customer(),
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

  defp sum_cost(rows), do: Enum.reduce(rows, 0, fn r, acc -> acc + r.cost_cents end)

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

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    current_mrr_cents = (List.last(assigns.revenue) || %{cents: 0}).cents
    assigns = assign(assigns, :current_mrr_cents, current_mrr_cents)

    ~H"""
    <.chrome section={:overview} page_title="overview" page_subtitle="current state of the system">
      <.ticker
        counts={@counts}
        current_mrr_cents={@current_mrr_cents}
        inference_24h_cents={@inference_24h_cents}
        inference_7d_cents={@inference_7d_cents}
      />

      <section aria-labelledby="growth-heading" class="px-8 pt-10 pb-12">
        <div class="flex items-baseline gap-3 mb-6">
          <span class="text-base-content/40" aria-hidden="true">▸</span>
          <h2 id="growth-heading" class="display text-2xl tracking-tight">growth</h2>
          <span class="text-sm text-base-content/45 ml-2">last 12 weeks, weekly buckets</span>
        </div>

        <div class="grid gap-px md:grid-cols-2 bg-base-content/15 border-y border-base-content/15">
          <.big_chart
            title="new harnesses / week"
            series={for b <- @activations, do: {b.week_start, b.count}}
            growth_pct={@activation_growth_pct}
            format_y={&format_count_short/1}
            format_summary={&format_count_summary/1}
            empty_label="awaiting first activation"
          />
          <.big_chart
            title="new MRR / week"
            series={for b <- @revenue, do: {b.week_start, b.cents}}
            growth_pct={@revenue_growth_pct}
            format_y={&format_cents_short/1}
            format_summary={&format_cents_summary/1}
            empty_label="awaiting first paid plan"
          />
        </div>

        <p class="mt-8 text-sm text-base-content/50">
          Surface drill-ins live in the sidebar.
          <span class="display-italic text-base-content/65">Pages</span>
          for the catalog of brains,
          <span class="display-italic text-base-content/65">inference</span>
          for upstream token spend, <span class="display-italic text-base-content/65">fleet</span>
          for machine health.
        </p>
      </section>
    </.chrome>
    """
  end

  # ── Ticker strip ────────────────────────────────────────────────

  attr :counts, :map, required: true
  attr :current_mrr_cents, :integer, required: true
  attr :inference_24h_cents, :integer, required: true
  attr :inference_7d_cents, :integer, required: true

  defp ticker(assigns) do
    ~H"""
    <div
      class="px-8 py-4 border-b border-base-content/10 flex items-baseline gap-0 text-sm overflow-x-auto"
      aria-label="System totals"
    >
      <.ticker_stat label="users" value={Integer.to_string(@counts.users)} />
      <.ticker_stat label="orgs" value={Integer.to_string(@counts.orgs)} />
      <.ticker_stat label="harnesses" value={Integer.to_string(@counts.harnesses)} />
      <.ticker_stat label="customer keys" value={Integer.to_string(@counts.customer_keys)} />
      <.ticker_stat label="mrr / wk" value={"$" <> format_dollars(@current_mrr_cents)} />
      <.ticker_stat label="inference 24h" value={"$" <> format_dollars(@inference_24h_cents)} />
      <.ticker_stat
        label="inference 7d"
        value={"$" <> format_dollars(@inference_7d_cents)}
        last
      />
    </div>
    """
  end

  attr :label, :string, required: true
  attr :value, :string, required: true
  attr :last, :boolean, default: false

  defp ticker_stat(assigns) do
    ~H"""
    <span class="flex items-baseline gap-2 pr-4 whitespace-nowrap">
      <span class="text-sm uppercase tracking-[0.18em] text-base-content/55">{@label}</span>
      <span class="text-sm">{@value}</span>
      <span :if={not @last} class="text-base-content/20 pl-2" aria-hidden="true">│</span>
    </span>
    """
  end

  # ── Big chart ────────────────────────────────────────────────────

  attr :title, :string, required: true
  attr :series, :list, required: true, doc: "list of {week_start, value} tuples, oldest first"
  attr :growth_pct, :float, required: true
  attr :format_y, :any, required: true, doc: "1-arity fn formatting a y-axis tick value"
  attr :format_summary, :any, required: true, doc: "1-arity fn formatting the summary value"
  attr :empty_label, :string, required: true

  defp big_chart(assigns) do
    values = Enum.map(assigns.series, fn {_, v} -> v end)
    raw_max = Enum.max([0 | values])
    empty? = raw_max == 0
    max_v = max(raw_max, 1)

    {_, latest_v} = List.last(assigns.series) || {nil, 0}
    {_, prior_v} = Enum.at(assigns.series, -2) || {nil, 0}

    assigns =
      assigns
      |> assign(:max_v, max_v)
      |> assign(:raw_max, raw_max)
      |> assign(:empty?, empty?)
      |> assign(:latest_v, latest_v)
      |> assign(:prior_v, prior_v)
      |> assign(:label_indices, label_indices(length(assigns.series)))

    ~H"""
    <article class="bg-base-100 p-6 flex flex-col" aria-label={@title}>
      <header class="flex items-baseline justify-between gap-4">
        <h3 class="text-sm uppercase tracking-[0.18em] text-base-content/80">{@title}</h3>
        <span class={[
          "text-sm whitespace-nowrap tabular-nums",
          growth_class(@growth_pct)
        ]}>
          <span aria-hidden="true">{growth_arrow(@growth_pct)}</span>
          {growth_sign(@growth_pct)}{:erlang.float_to_binary(@growth_pct, decimals: 1)}<span class="opacity-60">%</span>
          <span class="ml-1 text-base-content/40 uppercase tracking-wider">wow</span>
        </span>
      </header>

      <svg
        viewBox="0 0 480 200"
        class="mt-5 w-full h-auto"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={"#{@title}, last 12 weeks"}
      >
        <% chart_left = 44 %>
        <% chart_right = 472 %>
        <% chart_top = 12 %>
        <% chart_bottom = 158 %>
        <% chart_w = chart_right - chart_left %>
        <% chart_h = chart_bottom - chart_top %>
        <% n = max(length(@series), 1) %>
        <% gap = 4 %>
        <% bar_w = (chart_w - (n - 1) * gap) / n %>

        <g aria-hidden="true">
          <%= for {tick_value, frac} <- y_ticks(@raw_max) do %>
            <% y = chart_bottom - frac * chart_h %>
            <line
              x1={chart_left}
              x2={chart_right}
              y1={y}
              y2={y}
              stroke="currentColor"
              stroke-width="0.5"
              opacity="0.15"
            />
            <text
              x={chart_left - 6}
              y={y}
              text-anchor="end"
              dominant-baseline="middle"
              font-size="9"
              fill="currentColor"
              opacity="0.5"
              font-family="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {@format_y.(tick_value)}
            </text>
          <% end %>
        </g>

        <%= unless @empty? do %>
          <%= for {{_, value}, i} <- Enum.with_index(@series) do %>
            <% x = chart_left + i * (bar_w + gap) %>
            <% h = max(1, value / @max_v * chart_h) %>
            <% y = chart_bottom - h %>
            <% current? = i == n - 1 %>
            <rect
              x={x}
              y={y}
              width={bar_w}
              height={h}
              fill="currentColor"
              opacity={if current?, do: "0.95", else: "0.35"}
            />
            <line
              :if={value == 0}
              x1={x}
              x2={x + bar_w}
              y1={chart_bottom}
              y2={chart_bottom}
              stroke="currentColor"
              stroke-width="1.5"
              opacity="0.25"
            />
          <% end %>
        <% end %>

        <%= if @empty? do %>
          <text
            x={chart_left + chart_w / 2}
            y={chart_top + chart_h / 2}
            text-anchor="middle"
            dominant-baseline="middle"
            font-size="10"
            fill="currentColor"
            opacity="0.4"
            font-family="ui-monospace, SFMono-Regular, Menlo, monospace"
            letter-spacing="2"
          >
            {String.upcase(@empty_label)}
          </text>
          <%= for i <- 0..(n - 1) do %>
            <% x = chart_left + i * (bar_w + gap) %>
            <line
              x1={x}
              x2={x + bar_w}
              y1={chart_bottom}
              y2={chart_bottom}
              stroke="currentColor"
              stroke-width="1"
              opacity="0.2"
            />
          <% end %>
        <% end %>

        <g aria-hidden="true">
          <%= for i <- @label_indices do %>
            <% {week, _} = Enum.at(@series, i) %>
            <% x = chart_left + i * (bar_w + gap) + bar_w / 2 %>
            <text
              x={x}
              y={chart_bottom + 14}
              text-anchor="middle"
              font-size="9"
              fill="currentColor"
              opacity={if i == n - 1, do: "0.75", else: "0.4"}
              font-family="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {format_axis_date(week)}
            </text>
          <% end %>
        </g>

        <line
          x1={chart_left}
          x2={chart_right}
          y1={chart_bottom}
          y2={chart_bottom}
          stroke="currentColor"
          stroke-width="1"
          opacity="0.3"
        />

        <% current_x = chart_left + (n - 1) * (bar_w + gap) + bar_w / 2 %>
        <line
          x1={current_x}
          x2={current_x}
          y1={chart_bottom + 1}
          y2={chart_bottom + 6}
          stroke="currentColor"
          stroke-width="1.5"
          opacity="0.7"
        />
      </svg>

      <dl class="mt-6 grid grid-cols-2 gap-4 text-sm">
        <div class="flex flex-col gap-1">
          <dt class="uppercase tracking-[0.18em] text-base-content/55 text-sm">this week</dt>
          <dd class="text-lg tabular-nums">{@format_summary.(@latest_v)}</dd>
        </div>
        <div class="flex flex-col gap-1">
          <dt class="uppercase tracking-[0.18em] text-base-content/55 text-sm">prior week</dt>
          <dd class="text-lg text-base-content/60 tabular-nums">{@format_summary.(@prior_v)}</dd>
        </div>
      </dl>
    </article>
    """
  end

  # ── Helpers ──────────────────────────────────────────────────────

  defp y_ticks(0), do: [{0, 0.0}, {0, 1.0}]

  defp y_ticks(max_v) when is_integer(max_v) do
    mid = div(max_v, 2)
    [{0, 0.0}, {mid, 0.5}, {max_v, 1.0}]
  end

  defp label_indices(n) when n <= 1, do: [0]

  defp label_indices(n) do
    [0, div(n, 4), div(n, 2), div(3 * n, 4), n - 1]
    |> Enum.uniq()
    |> Enum.filter(&(&1 >= 0 and &1 < n))
  end

  defp format_axis_date(%Date{} = d), do: Calendar.strftime(d, "%b %-d")
  defp format_axis_date(_), do: ""

  defp format_count_short(n) when is_integer(n), do: Integer.to_string(n)

  defp format_count_summary(0), do: "0 brains"
  defp format_count_summary(1), do: "1 brain"
  defp format_count_summary(n) when is_integer(n), do: "#{n} brains"

  defp format_cents_short(0), do: "$0"
  defp format_cents_short(cents) when is_integer(cents), do: "$" <> format_dollars(cents)

  defp format_cents_summary(0), do: "$0.00 USD"

  defp format_cents_summary(cents) when is_integer(cents),
    do: "$" <> format_dollars(cents) <> " USD"

  defp format_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  defp growth_arrow(pct) when pct > 0, do: "▲ "
  defp growth_arrow(pct) when pct < 0, do: "▼ "
  defp growth_arrow(_), do: "■ "

  defp growth_sign(pct) when pct > 0, do: "+"
  defp growth_sign(_), do: ""

  defp growth_class(pct) when pct > 0, do: "text-success"
  defp growth_class(pct) when pct < 0, do: "text-error"
  defp growth_class(_), do: "text-base-content/55"
end
