defmodule GBrainWeb.Admin.InferenceLive do
  @moduledoc """
  Inference metering across all consumers. The page is built around
  one distinction operators actually care about: which cost came out
  of *our* pocket (platform key) versus the customer's pocket (customer
  key the proxy swapped in).

  Classification is authoritative: every `inference_usage` row carries
  `paid_by_org_id` (NULL = the env system key paid; populated = that
  org's customer key paid). Stamped at write time. No retroactive
  reclassification when keys rotate or get revoked.

  Read-only snapshot. Refresh via the button; no live updates because
  operator dashboards benefit from a stable picture you can scroll
  without rows shifting under you.
  """

  use GBrainWeb, :live_view

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Inference.Reports

  import GBrainWeb.AdminChrome, only: [chrome: 1]

  @windows [
    {"24h", 86_400},
    {"7d", 7 * 86_400},
    {"30d", 30 * 86_400}
  ]

  @impl true
  def mount(_params, _session, socket) do
    {:ok, socket |> assign(:page_title, "admin · inference") |> reload()}
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, reload(socket)}
  end

  defp reload(socket) do
    now = DateTime.utc_now()

    windows =
      Enum.map(@windows, fn {label, secs} ->
        since = DateTime.add(now, -secs, :second)
        per_harness = Reports.by_harness(since)
        totals = totals_for(per_harness)

        %{
          label: label,
          since: since,
          totals: totals,
          per_harness: Enum.take(per_harness, 15)
        }
      end)

    harness_index =
      windows
      |> Enum.flat_map(& &1.per_harness)
      |> Enum.map(& &1.harness_id)
      |> Enum.uniq()
      |> load_harnesses_by_id()

    shutoff = list_shutoffs() |> attach_harness_names()

    socket
    |> assign(:windows, windows)
    |> assign(:harness_index, harness_index)
    |> assign(:shutoff, shutoff)
  end

  defp totals_for(rows) do
    Enum.reduce(rows, %{platform_cents: 0, customer_cents: 0, calls: 0}, fn r, acc ->
      %{
        platform_cents: acc.platform_cents + r.platform_cents,
        customer_cents: acc.customer_cents + r.customer_cents,
        calls: acc.calls + r.calls
      }
    end)
  end

  defp load_harnesses_by_id([]), do: %{}

  defp load_harnesses_by_id(ids) do
    from(h in Harness, where: h.id in ^ids, select: {h.id, h.name})
    |> Repo.all()
    |> Map.new()
  end

  defp list_shutoffs do
    from(e in Entitlement,
      where: not is_nil(e.inference_shutoff_at),
      order_by: [desc: e.inference_shutoff_at],
      limit: 25
    )
    |> Repo.all()
  end

  defp attach_harness_names([]), do: []

  defp attach_harness_names(entitlements) do
    ids = Enum.map(entitlements, & &1.harness_id)
    names = load_harnesses_by_id(ids)

    Enum.map(entitlements, fn e ->
      %{
        harness_id: e.harness_id,
        name: Map.get(names, e.harness_id, "—"),
        shutoff_at: e.inference_shutoff_at,
        reason: e.inference_shutoff_reason
      }
    end)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:inference}
      page_title="inference"
      page_subtitle="who's paying for what. platform is our money. customer is theirs."
    >
      <:actions>
        <button
          phx-click="refresh"
          class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors min-h-[44px] px-2"
        >
          refresh
        </button>
      </:actions>

      <div class="px-8 py-8 space-y-12">
        <section aria-labelledby="totals-heading">
          <div class="flex items-baseline gap-3 mb-4">
            <span class="text-base-content/40" aria-hidden="true">▸</span>
            <h2 id="totals-heading" class="display text-xl tracking-tight">totals</h2>
            <span class="text-sm text-base-content/45 ml-2">
              platform = out of our pockets · customer = out of theirs
            </span>
          </div>

          <div class="overflow-x-auto">
            <table class="w-full max-w-3xl text-sm">
              <thead class="uppercase tracking-[0.18em] text-base-content/55">
                <tr class="border-b border-base-content/10">
                  <th class="text-left font-normal py-2 pr-8">window</th>
                  <th class="text-right font-normal py-2 px-4">platform</th>
                  <th class="text-right font-normal py-2 px-4">customer</th>
                  <th class="text-right font-normal py-2 px-4 text-base-content/40">total</th>
                  <th class="text-right font-normal py-2 pl-4">calls</th>
                </tr>
              </thead>
              <tbody>
                <tr :for={w <- @windows} class="border-b border-base-content/5">
                  <td class="py-3 pr-8 uppercase tracking-[0.18em] text-base-content/70">
                    last {w.label}
                  </td>
                  <td class={[
                    "text-right py-3 px-4 tabular-nums",
                    cost_class(w.totals.platform_cents, :platform)
                  ]}>
                    ${cents_to_dollars(w.totals.platform_cents)}
                  </td>
                  <td class="text-right py-3 px-4 tabular-nums text-base-content/80">
                    ${cents_to_dollars(w.totals.customer_cents)}
                  </td>
                  <td class="text-right py-3 px-4 tabular-nums text-base-content/45">
                    ${cents_to_dollars(w.totals.platform_cents + w.totals.customer_cents)}
                  </td>
                  <td class="text-right py-3 pl-4 tabular-nums text-base-content/70">
                    {w.totals.calls}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section :for={w <- @windows} aria-label={"per-brain spend, last #{w.label}"}>
          <div class="flex items-baseline gap-3 mb-4">
            <span class="text-base-content/40" aria-hidden="true">▸</span>
            <h2 class="display text-xl tracking-tight">per brain</h2>
            <span class="text-sm text-base-content/45 ml-2 uppercase tracking-[0.18em]">
              last {w.label}
            </span>
          </div>

          <p :if={w.per_harness == []} class="text-sm text-base-content/55">
            No inference in this window.
          </p>

          <div :if={w.per_harness != []} class="overflow-x-auto">
            <table class="w-full max-w-4xl text-sm border-separate border-spacing-y-1">
              <thead class="uppercase tracking-[0.18em] text-base-content/55">
                <tr>
                  <th class="text-left font-normal py-2 w-24">harness</th>
                  <th class="text-left font-normal py-2">name</th>
                  <th class="text-left font-normal py-2 w-20">billed</th>
                  <th class="text-right font-normal py-2 w-20">calls</th>
                  <th class="text-right font-normal py-2 w-24 px-3">platform</th>
                  <th class="text-right font-normal py-2 w-24 px-3">customer</th>
                  <th class="py-2 w-24"></th>
                </tr>
              </thead>
              <tbody>
                <tr :for={row <- w.per_harness} class="hover:bg-base-content/5">
                  <td class="py-2 text-base-content/80 tabular-nums">#{row.harness_id}</td>
                  <td class="py-2 text-base-content/80">
                    {harness_name(@harness_index, row.harness_id)}
                  </td>
                  <td class="py-2">
                    <.billed_to_badge customer_paid?={row.customer_paid?} />
                  </td>
                  <td class="text-right py-2 text-base-content/70 tabular-nums">
                    {row.calls}
                  </td>
                  <td class={[
                    "text-right py-2 px-3 tabular-nums",
                    cost_class(row.platform_cents, :platform)
                  ]}>
                    ${cents_to_dollars(row.platform_cents)}
                  </td>
                  <td class="text-right py-2 px-3 tabular-nums text-base-content/80">
                    ${cents_to_dollars(row.customer_cents)}
                  </td>
                  <td class="py-2 text-right">
                    <.link
                      navigate={~p"/admin/harnesses/#{row.harness_id}/activity"}
                      class="text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
                    >
                      activity →
                    </.link>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section aria-labelledby="shutoffs-heading">
          <div class="flex items-baseline gap-3 mb-4">
            <span class="text-base-content/40" aria-hidden="true">▸</span>
            <h2 id="shutoffs-heading" class="display text-xl tracking-tight">shutoffs</h2>
          </div>

          <p :if={@shutoff == []} class="text-sm text-base-content/55">
            No harnesses are shut off.
          </p>

          <table
            :if={@shutoff != []}
            class="w-full max-w-3xl text-sm border-separate border-spacing-y-1"
          >
            <thead class="uppercase tracking-[0.18em] text-base-content/55">
              <tr>
                <th class="text-left font-normal py-2">harness</th>
                <th class="text-left font-normal py-2">name</th>
                <th class="text-left font-normal py-2">shut off at</th>
                <th class="text-left font-normal py-2">reason</th>
              </tr>
            </thead>
            <tbody>
              <tr :for={s <- @shutoff} class="hover:bg-base-content/5">
                <td class="py-2 text-base-content/80 tabular-nums">#{s.harness_id}</td>
                <td class="py-2 text-base-content/80">{s.name}</td>
                <td class="py-2 text-base-content/70 tabular-nums">
                  {format_dt(s.shutoff_at)}
                </td>
                <td class="py-2 text-base-content/70">{s.reason || "—"}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
    </.chrome>
    """
  end

  defp harness_name(index, harness_id) when is_integer(harness_id),
    do: Map.get(index, harness_id, "—")

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  defp format_dt(%DateTime{} = dt),
    do: Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")

  defp format_dt(_), do: "—"

  # Platform cost is the only "watch this" number on the page — when
  # nonzero it's literally a line on our credit-card statement. Pull
  # it forward with weight; otherwise sit it quietly with the rest.
  defp cost_class(0, :platform), do: "text-base-content/40"
  defp cost_class(_cents, :platform), do: "text-warning font-medium"

  attr :customer_paid?, :boolean, required: true

  defp billed_to_badge(assigns) do
    ~H"""
    <span class={[
      "inline-flex items-center gap-1 text-sm uppercase tracking-[0.18em]",
      if(@customer_paid?, do: "text-base-content/70", else: "text-warning")
    ]}>
      <span class="inline-block w-1 h-1 rounded-full bg-current" aria-hidden="true"></span>
      {if @customer_paid?, do: "customer", else: "platform"}
    </span>
    """
  end
end
