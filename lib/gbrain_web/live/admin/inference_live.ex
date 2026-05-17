defmodule GBrainWeb.Admin.InferenceLive do
  @moduledoc """
  Inference metering across all consumers. Hot list (top spenders),
  totals per window, and the set of harnesses currently in shutoff.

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
        hot = Reports.hot(since, 25)
        %{label: label, since: since, total_cents: sum_cost(hot), top: Enum.take(hot, 10)}
      end)

    harness_index =
      hot_harness_ids(windows)
      |> load_harnesses_by_id()

    shutoff = list_shutoffs() |> attach_harness_names()

    socket
    |> assign(:windows, windows)
    |> assign(:harness_index, harness_index)
    |> assign(:shutoff, shutoff)
  end

  defp sum_cost(rows), do: Enum.reduce(rows, 0, fn r, acc -> acc + r.cost_cents end)

  defp hot_harness_ids(windows) do
    windows
    |> Enum.flat_map(& &1.top)
    |> Enum.filter(&(&1.consumer_type == "harness"))
    |> Enum.map(& &1.consumer_id)
    |> Enum.uniq()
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
      page_subtitle="upstream token spend per consumer, hot list, shutoff state"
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
          </div>
          <table class="text-sm">
            <tbody>
              <tr :for={w <- @windows} class="border-t border-base-content/10">
                <td class="pr-12 py-2 text-base-content/70 uppercase tracking-[0.18em]">
                  last {w.label}
                </td>
                <td class="text-right py-2 tabular-nums">${cents_to_dollars(w.total_cents)}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section :for={w <- @windows} aria-label={"top spenders, last #{w.label}"}>
          <div class="flex items-baseline gap-3 mb-4">
            <span class="text-base-content/40" aria-hidden="true">▸</span>
            <h2 class="display text-xl tracking-tight">top spenders</h2>
            <span class="text-sm text-base-content/45 ml-2 uppercase tracking-[0.18em]">
              last {w.label}
            </span>
          </div>

          <p :if={w.top == []} class="text-sm text-base-content/55">
            No inference in this window.
          </p>

          <table
            :if={w.top != []}
            class="w-full max-w-3xl text-sm border-separate border-spacing-y-1"
          >
            <thead class="uppercase tracking-[0.18em] text-base-content/55">
              <tr>
                <th class="text-left font-normal py-2">consumer</th>
                <th class="text-left font-normal py-2">name</th>
                <th class="text-right font-normal py-2">calls</th>
                <th class="text-right font-normal py-2">cost</th>
                <th class="py-2"></th>
              </tr>
            </thead>
            <tbody>
              <tr :for={row <- w.top} class="hover:bg-base-content/5">
                <td class="py-2 text-base-content/80 tabular-nums">
                  {row.consumer_type} #{row.consumer_id}
                </td>
                <td class="py-2 text-base-content/80">{harness_name(@harness_index, row)}</td>
                <td class="text-right py-2 text-base-content/70 tabular-nums">{row.calls}</td>
                <td class="text-right py-2 tabular-nums">
                  ${cents_to_dollars(row.cost_cents)}
                </td>
                <td class="py-2">
                  <.link
                    :if={row.consumer_type == "harness"}
                    navigate={~p"/admin/harnesses/#{row.consumer_id}/activity"}
                    class="text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
                  >
                    activity →
                  </.link>
                </td>
              </tr>
            </tbody>
          </table>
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

  defp harness_name(index, %{consumer_type: "harness", consumer_id: id}),
    do: Map.get(index, id, "—")

  defp harness_name(_, _), do: "—"

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  defp format_dt(%DateTime{} = dt),
    do: Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")

  defp format_dt(_), do: "—"
end
