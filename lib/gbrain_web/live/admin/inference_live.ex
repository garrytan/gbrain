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
    <div class="min-h-dvh bg-base-100 text-base-content font-mono">
      <header class="border-b border-base-content/15 px-6 py-4 flex items-baseline justify-between">
        <div>
          <p class="text-xs opacity-55">
            <.link navigate={~p"/admin"} class="hover:opacity-100 opacity-70">← admin</.link>
          </p>
          <h1 class="text-lg mt-1">inference</h1>
          <p class="text-xs opacity-55 mt-1">
            upstream token spend per consumer, hot list, shutoff state
          </p>
        </div>
        <button
          phx-click="refresh"
          class="text-xs opacity-70 hover:opacity-100 underline"
        >
          refresh
        </button>
      </header>

      <main id="main-content" class="p-6 space-y-10">
        <section>
          <h2 class="text-xs uppercase tracking-wider opacity-55 mb-3">totals</h2>
          <table class="text-xs">
            <tbody>
              <tr :for={w <- @windows} class="border-t border-base-content/10">
                <td class="pr-8 py-1.5 opacity-70">last {w.label}</td>
                <td class="text-right">${cents_to_dollars(w.total_cents)}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section :for={w <- @windows}>
          <h2 class="text-xs uppercase tracking-wider opacity-55 mb-3">
            top spenders · last {w.label}
          </h2>

          <p :if={w.top == []} class="text-xs opacity-55">No inference in this window.</p>

          <table :if={w.top != []} class="text-xs w-full max-w-3xl border-separate border-spacing-y-1">
            <thead class="text-[10px] uppercase tracking-wider opacity-55">
              <tr>
                <th class="text-left">consumer</th>
                <th class="text-left">name</th>
                <th class="text-right">calls</th>
                <th class="text-right">cost</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr :for={row <- w.top} class="hover:bg-base-content/5">
                <td class="opacity-80">{row.consumer_type} #{row.consumer_id}</td>
                <td class="opacity-80">{harness_name(@harness_index, row)}</td>
                <td class="text-right opacity-70">{row.calls}</td>
                <td class="text-right">${cents_to_dollars(row.cost_cents)}</td>
                <td>
                  <.link
                    :if={row.consumer_type == "harness"}
                    navigate={~p"/admin/harnesses/#{row.consumer_id}/activity"}
                    class="underline opacity-70 hover:opacity-100"
                  >
                    activity →
                  </.link>
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        <section>
          <h2 class="text-xs uppercase tracking-wider opacity-55 mb-3">shutoffs</h2>

          <p :if={@shutoff == []} class="text-xs opacity-55">No harnesses are shut off.</p>

          <table
            :if={@shutoff != []}
            class="text-xs w-full max-w-3xl border-separate border-spacing-y-1"
          >
            <thead class="text-[10px] uppercase tracking-wider opacity-55">
              <tr>
                <th class="text-left">harness</th>
                <th class="text-left">name</th>
                <th class="text-left">shut off at</th>
                <th class="text-left">reason</th>
              </tr>
            </thead>
            <tbody>
              <tr :for={s <- @shutoff} class="hover:bg-base-content/5">
                <td class="opacity-80">#{s.harness_id}</td>
                <td class="opacity-80">{s.name}</td>
                <td class="opacity-70">{format_dt(s.shutoff_at)}</td>
                <td class="opacity-70">{s.reason || "—"}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </main>
    </div>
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
