defmodule GBrainWeb.Ministry.MachinesLive do
  @moduledoc """
  Cross-fleet operator dashboard. One panel per dimension:

    * **Derived health** — what the probe sees right now.
    * **Lifecycle** — what we *want* the machine to be doing.
    * **Drift** — tenants on images older than their plan's pin.
    * **In flight** — recovery attempts currently running.
    * **Escalations (24h)** — the page-this-human list.
    * **Blast radius** — current caps + headroom.

  Snapshot on mount; manual refresh. Operator dashboards benefit from
  a still picture you can scroll without rows jumping.
  """

  use GBrainWeb, :live_view

  alias GBrain.Fleet
  alias GBrain.Fleet.{BlastRadius, Stats}

  import GBrainWeb.MinistryChrome, only: [chrome: 1, machines_subnav: 1]

  @impl true
  def mount(_params, _session, socket) do
    {:ok, assign_snapshot(socket, "admin · machines")}
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, assign_snapshot(socket, socket.assigns.page_title)}
  end

  defp assign_snapshot(socket, page_title) do
    drift = Fleet.fleet_drift_status()

    socket
    |> assign(:page_title, page_title)
    |> assign(:derived, Stats.by_derived_status())
    |> assign(:lifecycle, Stats.by_lifecycle_status())
    |> assign(:in_flight, Stats.in_flight_recoveries())
    |> assign(:escalations, Stats.recent_escalations(24))
    |> assign(:drift_rows, drift)
    |> assign(:drift_counts, drift_summary(drift))
    |> assign(:caps, %{
      provisioning: BlastRadius.max_concurrent_provisioning(),
      upgrading: BlastRadius.max_concurrent_upgrading(),
      recovery_per_machine: BlastRadius.max_recovery_attempts_per_machine_per_hour(),
      recovery_per_org: BlastRadius.max_recovery_attempts_per_org_per_hour()
    })
    |> assign(:refreshed_at, DateTime.utc_now())
  end

  defp drift_summary(rows) do
    Enum.frequencies_by(rows, & &1.drift)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:machines}
      page_title="machines · cockpit"
      page_subtitle={"snapshot at " <> Calendar.strftime(@refreshed_at, "%Y-%m-%d %H:%M:%S UTC")}
    >
      <:actions>
        <button
          phx-click="refresh"
          class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors min-h-[44px] px-2"
        >
          refresh
        </button>
      </:actions>

      <.machines_subnav active={:cockpit} />

      <div class="px-4 sm:px-8 py-6 sm:py-8 space-y-8 sm:space-y-10">
        <section aria-labelledby="health-counts">
          <h2 id="health-counts" class="text-xs uppercase tracking-wider opacity-55 mb-3">
            derived health
          </h2>
          <.counter_grid counts={@derived} />
        </section>

        <section aria-labelledby="lifecycle-counts">
          <h2 id="lifecycle-counts" class="text-xs uppercase tracking-wider opacity-55 mb-3">
            lifecycle
          </h2>
          <.counter_grid counts={@lifecycle} />
        </section>

        <section aria-labelledby="drift">
          <h2 id="drift" class="text-xs uppercase tracking-wider opacity-55 mb-3">
            image drift
          </h2>
          <.counter_grid counts={@drift_counts} />

          <div :if={Map.get(@drift_counts, :drifted, 0) > 0} class="mt-4 text-xs">
            <p class="opacity-55 mb-2">drifted tenants:</p>
            <div class="overflow-x-auto -mx-4 sm:mx-0 px-4 sm:px-0">
              <table class="w-full min-w-[40rem]">
                <tbody>
                  <tr :for={r <- drifted_only(@drift_rows)} class="hover:bg-base-content/5">
                    <td class="pr-4 whitespace-nowrap">{r.kind}</td>
                    <td class="pr-4 whitespace-nowrap">#{r.owner_id}</td>
                    <td class="pr-4 whitespace-nowrap">{r.owner_name}</td>
                    <td class="pr-4 whitespace-nowrap">{r.running || "<nil>"}</td>
                    <td class="whitespace-nowrap">→ {r.expected || "<nil>"}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section aria-labelledby="in-flight">
          <h2 id="in-flight" class="text-xs uppercase tracking-wider opacity-55 mb-3">
            recoveries in flight ({length(@in_flight)})
          </h2>
          <p :if={@in_flight == []} class="text-sm opacity-55">none</p>
          <div :if={@in_flight != []} class="overflow-x-auto -mx-4 sm:mx-0 px-4 sm:px-0">
            <table class="text-xs w-full min-w-[28rem]">
              <thead class="text-[10px] uppercase opacity-55">
                <tr>
                  <th class="text-left pr-4 whitespace-nowrap">machine</th>
                  <th class="text-left pr-4 whitespace-nowrap">attempt</th>
                  <th class="text-left pr-4 whitespace-nowrap">action</th>
                  <th class="text-left whitespace-nowrap">started</th>
                </tr>
              </thead>
              <tbody>
                <tr :for={r <- @in_flight}>
                  <td class="pr-4 whitespace-nowrap">#{r.machine_id}</td>
                  <td class="pr-4 whitespace-nowrap">{r.attempt_count}</td>
                  <td class="pr-4 whitespace-nowrap">{r.action}</td>
                  <td class="whitespace-nowrap">{Calendar.strftime(r.started_at, "%H:%M:%S")}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section aria-labelledby="escalations">
          <h2 id="escalations" class="text-xs uppercase tracking-wider opacity-55 mb-3">
            escalations (last 24h) ({length(@escalations)})
          </h2>
          <p :if={@escalations == []} class="text-sm opacity-55">
            none — recovery ladder isn't bottoming out
          </p>
          <div :if={@escalations != []} class="overflow-x-auto -mx-4 sm:mx-0 px-4 sm:px-0">
            <table class="text-xs w-full min-w-[32rem]">
              <thead class="text-[10px] uppercase opacity-55">
                <tr>
                  <th class="text-left pr-4 whitespace-nowrap">machine</th>
                  <th class="text-left pr-4 whitespace-nowrap">attempt</th>
                  <th class="text-left pr-4 whitespace-nowrap">when</th>
                  <th class="text-left">reason</th>
                </tr>
              </thead>
              <tbody>
                <tr :for={e <- @escalations} class="text-error/90">
                  <td class="pr-4 whitespace-nowrap">#{e.machine_id}</td>
                  <td class="pr-4 whitespace-nowrap">{e.attempt_count}</td>
                  <td class="pr-4 whitespace-nowrap">
                    {Calendar.strftime(e.started_at, "%m-%d %H:%M")}
                  </td>
                  <td class="truncate">{e.reason || "—"}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section aria-labelledby="caps">
          <h2 id="caps" class="text-xs uppercase tracking-wider opacity-55 mb-3">
            blast-radius caps
          </h2>
          <dl class="text-xs grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1">
            <dt class="opacity-55">max concurrent :provisioning</dt>
            <dd>
              {Map.get(@lifecycle, :provisioning, 0)} / {@caps.provisioning}
            </dd>
            <dt class="opacity-55">max concurrent :upgrading</dt>
            <dd>
              {Map.get(@lifecycle, :upgrading, 0)} / {@caps.upgrading}
            </dd>
            <dt class="opacity-55">max recovery / machine / hour</dt>
            <dd>{@caps.recovery_per_machine}</dd>
            <dt class="opacity-55">max recovery / org / hour</dt>
            <dd>{@caps.recovery_per_org}</dd>
          </dl>
        </section>
      </div>
    </.chrome>
    """
  end

  attr :counts, :map, required: true

  defp counter_grid(assigns) do
    ~H"""
    <div class="grid grid-cols-3 sm:grid-cols-5 md:grid-cols-7 gap-3 text-xs">
      <div
        :for={{status, count} <- Enum.sort(@counts)}
        class="border border-base-content/10 rounded px-3 py-2"
      >
        <div class="opacity-55">{status}</div>
        <div class="text-base mt-1">{count}</div>
      </div>
    </div>
    """
  end

  defp drifted_only(rows), do: Enum.filter(rows, &(&1.drift == :drifted))
end
