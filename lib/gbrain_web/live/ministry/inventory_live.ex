defmodule GBrainWeb.Ministry.InventoryLive do
  @moduledoc """
  Fleet inventory — what every brain is actually running, and the
  distribution across the fleet. Backs `GBrain.Fleet.Inventory.snapshot/0`.

  Three sections:

    1. Summary ticker (count of brains, orgs, distinct images, distinct sizes).
    2. Distribution panels (image / fly_size / memory / plan_id) — quick
       read of "we have N brains on image X, M on image Y, …"
    3. Full table — one row per brain with entitled vs running side
       by side. Drifted fields render with a small marker so a
       scanner can spot them; aligned fields render normally.

  Snapshot on mount, manual refresh. Same rationale as the other
  /ministry pages: stable picture for scrolling, not a live feed.
  """

  use GBrainWeb, :live_view

  alias GBrain.Fleet.Inventory

  import GBrainWeb.MinistryChrome, only: [chrome: 1, fleet_subnav: 1]

  @impl true
  def mount(_params, _session, socket) do
    {:ok, assign_snapshot(socket)}
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, assign_snapshot(socket)}
  end

  defp assign_snapshot(socket) do
    rows = Inventory.snapshot()

    socket
    |> assign(:page_title, "admin · inventory")
    |> assign(:rows, rows)
    |> assign(:total_brains, length(rows))
    |> assign(
      :total_orgs,
      rows |> Enum.map(& &1.org) |> Enum.reject(&is_nil/1) |> Enum.uniq_by(& &1.id) |> length()
    )
    |> assign(:image_distribution, Inventory.distribution_sorted(rows, [:running, :image_ref]))
    |> assign(:size_distribution, Inventory.distribution_sorted(rows, [:running, :fly_size]))
    |> assign(:memory_distribution, Inventory.distribution_sorted(rows, [:running, :memory_mb]))
    |> assign(:plan_distribution, Inventory.distribution_sorted(rows, [:entitled, :plan_id]))
    |> assign(:refreshed_at, DateTime.utc_now())
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:fleet}
      page_title="fleet · inventory"
      page_subtitle="what every brain is running, fleet-wide"
    >
      <.fleet_subnav active={:inventory} />
      <:actions>
        <button
          type="button"
          phx-click="refresh"
          class="text-sm uppercase tracking-[0.18em] opacity-60 hover:opacity-100"
        >
          refresh
        </button>
      </:actions>

      <%!-- Summary ticker --%>
      <div
        class="px-8 py-4 border-b border-base-content/10 flex items-baseline gap-0 text-sm overflow-x-auto"
        aria-label="Inventory totals"
      >
        <.ticker_stat label="brains" value={Integer.to_string(@total_brains)} />
        <.ticker_stat label="orgs" value={Integer.to_string(@total_orgs)} />
        <.ticker_stat
          label="distinct images"
          value={Integer.to_string(length(@image_distribution))}
        />
        <.ticker_stat
          label="distinct sizes"
          value={Integer.to_string(length(@size_distribution))}
          last
        />
      </div>

      <p class="px-8 pt-4 text-sm text-base-content/55">
        snapshotted {Calendar.strftime(@refreshed_at, "%Y-%m-%d %H:%M:%S UTC")}
      </p>

      <%!-- Distribution panels --%>
      <section aria-labelledby="distributions-heading" class="px-8 pt-8 pb-8">
        <h2 id="distributions-heading" class="display text-lg mb-4">distribution</h2>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-10 gap-y-8">
          <.distribution_panel title="by runtime image" rows={@image_distribution} />
          <.distribution_panel title="by fly size" rows={@size_distribution} />
          <.distribution_panel title="by memory (mb)" rows={@memory_distribution} />
          <.distribution_panel title="by plan" rows={@plan_distribution} />
        </div>
      </section>

      <%!-- Full table --%>
      <section aria-labelledby="inventory-heading" class="px-8 pb-12">
        <h2 id="inventory-heading" class="display text-lg mb-4">all brains</h2>

        <p :if={@rows == []} class="text-sm text-base-content/55">No brains in the system.</p>

        <table :if={@rows != []} class="w-full text-sm border-separate border-spacing-y-1">
          <thead class="text-sm uppercase tracking-[0.18em] text-base-content/55">
            <tr>
              <th class="text-left font-normal py-2 w-12">id</th>
              <th class="text-left font-normal py-2">name</th>
              <th class="text-left font-normal py-2">org</th>
              <th class="text-left font-normal py-2">image</th>
              <th class="text-left font-normal py-2">size</th>
              <th class="text-right font-normal py-2 px-3">memory</th>
              <th class="text-right font-normal py-2 px-3">volume</th>
              <th class="text-left font-normal py-2">status</th>
            </tr>
          </thead>
          <tbody>
            <tr :for={row <- @rows} class="hover:bg-base-content/5">
              <td class="py-2 tabular-nums text-base-content/70">{row.harness.id}</td>
              <td class="py-2">
                <.link
                  navigate={~p"/ministry/harnesses/#{row.harness.id}/activity"}
                  class="hover:text-primary transition-colors"
                >
                  {row.harness.name || "—"}
                </.link>
              </td>
              <td class="py-2 text-base-content/70">
                {row.org && row.org.name}
              </td>
              <td class="py-2 font-mono text-xs">
                <.diff_cell entitled={row.entitled.docker_image} running={row.running.image_ref} />
              </td>
              <td class="py-2 font-mono text-xs">
                <.diff_cell entitled={row.entitled.fly_size} running={row.running.fly_size} />
              </td>
              <td class="py-2 text-right tabular-nums font-mono text-xs px-3">
                <.diff_cell entitled={row.entitled.memory_mb} running={row.running.memory_mb} />
              </td>
              <td class="py-2 text-right tabular-nums font-mono text-xs px-3">
                <.diff_cell entitled={row.entitled.volume_gb} running={row.running.volume_gb} />
              </td>
              <td class="py-2 text-base-content/70">
                {row.running.status || "—"}
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </.chrome>
    """
  end

  # ── Components ─────────────────────────────────────────────────

  attr :title, :string, required: true
  attr :rows, :list, required: true

  defp distribution_panel(assigns) do
    ~H"""
    <article>
      <h3 class="text-sm uppercase tracking-[0.18em] text-base-content/55 mb-2">{@title}</h3>
      <p :if={@rows == []} class="text-sm text-base-content/45">no data</p>
      <ul :if={@rows != []} class="space-y-1 text-sm font-mono">
        <li :for={{key, count} <- @rows} class="flex items-baseline justify-between gap-3">
          <span class="truncate text-xs">{format_key(key)}</span>
          <span class="tabular-nums text-base-content/70">{count}</span>
        </li>
      </ul>
    </article>
    """
  end

  defp format_key(nil), do: "—"
  defp format_key(key) when is_binary(key), do: key
  defp format_key(key), do: inspect(key)

  attr :entitled, :any, required: true
  attr :running, :any, required: true

  defp diff_cell(assigns) do
    drift? =
      not is_nil(assigns.entitled) and
        not is_nil(assigns.running) and
        assigns.entitled != assigns.running

    assigns = assign(assigns, :drift?, drift?)

    ~H"""
    <span class={if @drift?, do: "text-warning", else: "text-base-content/80"}>
      {format_cell(@running)}
    </span>
    <span :if={@drift?} class="block text-base-content/45 text-xs">
      entitled: {format_cell(@entitled)}
    </span>
    """
  end

  defp format_cell(nil), do: "—"
  defp format_cell(v) when is_binary(v), do: short_image(v)
  defp format_cell(v) when is_integer(v), do: Integer.to_string(v)
  defp format_cell(v) when is_atom(v), do: Atom.to_string(v)
  defp format_cell(v), do: inspect(v)

  # Image refs are long; trim the registry/org prefix so the table
  # stays scannable. Full ref still readable on hover (browser tooltip
  # via the <span title=…> equivalent could be added if needed).
  defp short_image("registry.fly.io/" <> rest), do: rest
  defp short_image(other), do: other

  # ── Ticker stat (mirrors the one in IndexLive — duplicated rather
  # than extracted because the two pages are otherwise independent
  # and a shared ticker component is premature) ─────────────────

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
end
